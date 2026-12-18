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
    isoAliases: ['ara', 'ar', 'arb', 'arabic', 'العربية', 'العربيه', 'عربي', 'عربى'],
    textPatterns: [
      /\barabic\b/i,
      /\bara\b/i,
      /\barb\b/i,
      /\bar[\s._-]?subs?\b/i,
      /\b(?:shahid|osn\+?|starzplay|viu)\b/i,
      /العربي[ةه]|عرب[يى]|مترجم/,
      /🇸🇦|🇪🇬|🇦🇪|🇲🇦|🇯🇴|🇱🇧|🇰🇼|🇶🇦/,
    ],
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
  /\bmulti[\s.-]?subs?\b/i,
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
  /\btsundere[\s.-]?raws\b/i,
  /\byameii\b/i,
  /🇬🇧.*🇸🇦|🇸🇦.*🇬🇧/,
];

const LIKELY_STREAMING_SUB_REGEX =
  /\b(?:nf|nflx|netflix|atvp|apple[\s.-]*tv\+?|dsnp|dsny|disney[\s.-]*(?:\+|plus)|amzn|amazon|prime[\s.-]*video|crunchyroll|hmax|max\.web|flux|ntb|tepes|cmrg|successfulcrab|playweb|smurf|ggwp|peculate|kogi|naisu|ethel|edith|syncopy|hone|truffle|multi)\b/i;

const TRUSTED_WEB_GROUPS =
  /\b(?:flux|ntb|amzn|amazon|atvp|apple[\s.-]*tv\+?|dsnp|dsny|disney[\s.-]*(?:\+|plus)|hmax|nf|nflx|netflix|crunchyroll|tepes|cmrg|successfulcrab|playweb|ggwp|peculate|kogi|naisu|ethel|edith|syncopy|hone|truffle|subsplease|erai[\s.-]?raws|varyg|toons?hub)\b/i;

const WEB_DL_REGEX = /(?:^|[^a-z0-9])web[\s.-]?dl(?=$|[^a-z0-9])/i;

const MAJOR_STREAMING_PLATFORM_PATTERNS: Array<{ platform: string; regex: RegExp }> = [
  {
    platform: 'Netflix',
    regex:
      /(?:^|[^a-z0-9])(?:netflix|nflx)(?=$|[^a-z0-9])|(?:^|[^a-z0-9])nf(?=[\s.-]+(?:web[\s.-]?dl|webrip|web|2160p|1080p|720p|ddp|eac3|ac3|h\.?26[45]|x26[45]|hevc|avc|hdr|dv|dovi)\b)|(?:\b(?:2160p|1080p|720p|4k|uhd)[\s.-]+nf(?=$|[^a-z0-9]))|\[nf\]/i,
  },
  {
    platform: 'Amazon',
    regex:
      /(?:^|[^a-z0-9])(?:amzn|amazon|prime[\s.-]?video)(?=$|[^a-z0-9])|(?:^|[^a-z0-9])apv(?=[\s.-]+(?:web[\s.-]?dl|webrip|web)\b)/i,
  },
  {
    platform: 'Apple TV+',
    regex:
      /(?:^|[^a-z0-9])(?:atvp|apple[\s.-]?tv\+?|appletv\+?)(?=$|[^a-z0-9])|(?:^|[^a-z0-9])apt(?=[\s.-]+(?:web[\s.-]?dl|webrip)\b)/i,
  },
  {
    platform: 'Disney+',
    regex: /(?:^|[^a-z0-9])(?:dsnp|dsny|disney[\s.-]?plus|disney\+|disneyplus)(?=$|[^a-z0-9])/i,
  },
  {
    platform: 'Crunchyroll',
    regex:
      /(?:^|[^a-z0-9])crunchyroll(?=$|[^a-z0-9])|(?:^|[^a-z0-9])cr(?=[\s.-]+(?:web[\s.-]?dl|webrip|web)\b)|(?:\b(?:2160p|1080p|720p)[\s.-]+cr(?=$|[^a-z0-9]))|\[cr\]|\(cr\)/i,
  },
];

/**
 * Detects major global streaming platforms (Netflix, Amazon, Apple TV+, Disney+, Crunchyroll)
 * whose WEB-DL releases almost always include embedded multi-language (including Arabic)
 * subtitle packs without putting "AR" or "Arabic" in the filename.
 */
export function detectMajorStreamingWebDlPlatform(
  combinedText: string,
): { platform: string; isWebDl: boolean } | null {
  // Normalize underscores to spaces so `_NF_WEB-DL_` or `_CR_WEB-DL_` matches cleanly
  const norm = combinedText.replace(/_/g, ' ');
  for (const entry of MAJOR_STREAMING_PLATFORM_PATTERNS) {
    if (entry.regex.test(norm)) {
      return {
        platform: entry.platform,
        isWebDl: WEB_DL_REGEX.test(norm),
      };
    }
  }
  return null;
}

const CACHED_DEBRID_PATTERNS: Array<{ provider: string; regex: RegExp }> = [
  { provider: 'RD+', regex: /\[?\bRD\+\]?/i },
  { provider: 'AD+', regex: /\[?\bAD\+\]?/i },
  { provider: 'TB+', regex: /\[?\bTB\+\]?/i },
  { provider: 'TB+', regex: /\btorbox\s*\((?:instant|your\s+media|cached)\)/i },
  { provider: 'PM+', regex: /\[?\bPM\+\]?/i },
  { provider: 'DL+', regex: /\[?\bDL\+\]?/i },
  { provider: 'ED+', regex: /\[?\bED\+\]?/i },
  { provider: 'OC+', regex: /\[?\bOC\+\]?/i },
  { provider: 'Cached', regex: /⚡/ },
];

const UNCACHED_DEBRID_REGEX =
  /\[(?:RD|AD|TB|PM|DL|ED|OC)(?:\s*(?:download|dl|uncached|⏳|⬇️|-))?\]|(?:^|[\s|•·([])(?:RD|AD|TB|PM|DL|ED|OC)\s*(?:download|uncached|⏳|⬇️)|⏳|\btorbox\s*\(download\)|\buncached\b/i;

const TORBOX_URL_REGEX =
  /(?:^https?:\/\/[^/]*torbox\.app\b|\/(?:resolve|playback|stream|play)\/[^?]*\btorbox\b|\/torbox\/|[?&](?:service|debrid|provider)=torbox\b)/i;

const TORBOX_TEXT_REGEX =
  /\btorbox\b|\[TB(?:[+\-⏳⚡⬇️]|\s+(?:download|dl|cached|instant|uncached))?\]|(?:^|[\s|•·([])TB[+⚡⏳⬇️](?=$|[\s|•·)\]])|(?:^|[\s|•·([])[⚡⏳⬇️]\s*TB(?=$|[\s|•·)\]+])/i;

const DEBRID_RESOLVER_URL_REGEX =
  /(?:\/resolve\/(?:torbox|realdebrid|alldebrid|premiumize|debridlink|offcloud|easydebrid|putio|pikpak|debrid)\b|\/(?:torbox|realdebrid|alldebrid|premiumize|debridlink|offcloud|easydebrid)\/|\/(?:playback|stremio\/torz)\/|torrentio\.strem\.fun\/resolve|comet\.|mediafusion\.|stremthru\.|jackettio\.|knightcrawler\.|aiostreams\.|torbox\.app\/|real-debrid\.com\/|alldebrid\.com\/|premiumize\.me\/|debrid-link\.com\/)/i;

const DEBRID_PROVIDER_TEXT_REGEX =
  /\b(?:torbox|real-?debrid|alldebrid|premiumize|debrid-?link|offcloud|easydebrid)\b|\[(?:RD|AD|TB|PM|DL|ED|OC)[+\-⏳⚡⬇️]?\]|(?:^|[\s|•·([])(?:RD|AD|TB|PM|DL|ED|OC)\+(?=$|[\s|•·)\]])/i;

export type StreamProbePolicy =
  | 'direct-fast'
  | 'debrid-throttled'
  | 'torbox-hint-only'
  | 'skip-uncached';

export function buildStreamCombinedText(stream: StremioStreamRaw): string {
  return [
    stream.name ?? '',
    stream.addonName ?? '',
    stream.title ?? '',
    stream.description ?? '',
    stream.behaviorHints?.filename ?? '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Returns true if the stream is served through TorBox (where hitting resolver URLs
 * invokes TorBox's API and can occupy active/queued download slots).
 */
export function isTorBoxStream(stream: StremioStreamRaw, combinedText?: string): boolean {
  if (typeof stream.url === 'string' && TORBOX_URL_REGEX.test(stream.url)) {
    return true;
  }
  const text = combinedText ?? buildStreamCombinedText(stream);
  return TORBOX_TEXT_REGEX.test(text);
}

/**
 * Returns true if the stream URL points to a Debrid resolver/proxy endpoint rather than
 * a plain direct media CDN URL.
 */
export function isDebridResolverUrl(rawUrl?: string, combinedText?: string): boolean {
  if (typeof rawUrl === 'string' && DEBRID_RESOLVER_URL_REGEX.test(rawUrl)) {
    return true;
  }
  if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl) && combinedText) {
    return DEBRID_PROVIDER_TEXT_REGEX.test(combinedText);
  }
  return false;
}

export function getLanguageSpec(code: string): LanguageSpec {
  const norm = code.trim().toLowerCase();
  return (
    SUPPORTED_SUB_LANGUAGES.find(
      (spec) => spec.code === norm || spec.isoAliases.includes(norm),
    ) ?? SUPPORTED_SUB_LANGUAGES[0]
  );
}

const EXTRA_ISO_639_2_MAP: Record<string, string> = {
  it: 'ita',
  ita: 'ita',
  ru: 'rus',
  rus: 'rus',
  ko: 'kor',
  kor: 'kor',
  zh: 'chi',
  zho: 'chi',
  chi: 'chi',
  nl: 'dut',
  nld: 'dut',
  dut: 'dut',
  pl: 'pol',
  pol: 'pol',
  he: 'heb',
  iw: 'heb',
  heb: 'heb',
  fa: 'per',
  fas: 'per',
  per: 'per',
  hi: 'hin',
  hin: 'hin',
  id: 'ind',
  ind: 'ind',
  vi: 'vie',
  vie: 'vie',
  th: 'tha',
  tha: 'tha',
  el: 'gre',
  ell: 'gre',
  gre: 'gre',
  sv: 'swe',
  swe: 'swe',
  no: 'nor',
  nob: 'nor',
  nor: 'nor',
  da: 'dan',
  dan: 'dan',
  fi: 'fin',
  fin: 'fin',
  cs: 'cze',
  ces: 'cze',
  cze: 'cze',
  hu: 'hun',
  hun: 'hun',
  ro: 'rum',
  ron: 'rum',
  rum: 'rum',
  uk: 'ukr',
  ukr: 'ukr',
  ms: 'may',
  msa: 'may',
  may: 'may',
};

/**
 * Normalizes any MKV/MP4/mpv subtitle language tag (e.g. `ar`, `ar-SA`, `ar-001`, `arb`,
 * `und` + title `"Arabic (Saudi)"`) into Stremio Web's canonical ISO 639-2 code (`ara`, `eng`, etc.)
 * so embedded tracks appear in the proper language category (e.g. "العربية") and auto-select cleanly.
 */
export function normalizeSubtitleLanguageCode(
  lang?: string | null,
  title?: string | null,
): string {
  const rawLang = (lang ?? '').trim().toLowerCase();
  const baseLang = rawLang.split(/[-_\s]/)[0] ?? '';

  if (rawLang && baseLang !== 'und' && baseLang !== 'unk' && baseLang !== 'unknown' && baseLang !== 'mul') {
    for (const spec of SUPPORTED_SUB_LANGUAGES) {
      if (
        spec.code === rawLang ||
        spec.code === baseLang ||
        spec.isoAliases.includes(rawLang) ||
        spec.isoAliases.includes(baseLang) ||
        spec.textPatterns.some((re) => re.test(rawLang))
      ) {
        return spec.code;
      }
    }
    if (EXTRA_ISO_639_2_MAP[baseLang]) {
      return EXTRA_ISO_639_2_MAP[baseLang];
    }
  }

  const rawTitle = (title ?? '').trim();
  if (rawTitle) {
    for (const spec of SUPPORTED_SUB_LANGUAGES) {
      if (spec.textPatterns.some((re) => re.test(rawTitle))) {
        return spec.code;
      }
    }
  }

  return rawLang || 'und';
}

/**
 * Builds an mpv `slang` preference list (e.g. `ara,ar,arb,ar-sa,ar-eg,ar-ae,ar-001`)
 * so libmpv immediately picks matching embedded subtitles on file load.
 */
export function getMpvSlangList(preferredCode: string): string {
  const spec = getLanguageSpec(preferredCode);
  const codes = new Set<string>([spec.code]);
  for (const alias of spec.isoAliases) {
    if (/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i.test(alias)) {
      codes.add(alias.toLowerCase());
    }
  }
  if (spec.code === 'ara') {
    codes.add('ar-sa');
    codes.add('ar-eg');
    codes.add('ar-ae');
    codes.add('ar-001');
  } else if (spec.code === 'eng') {
    codes.add('en-us');
    codes.add('en-gb');
  } else if (spec.code === 'por') {
    codes.add('pt-br');
    codes.add('pt-pt');
  } else if (spec.code === 'spa') {
    codes.add('es-419');
    codes.add('es-es');
    codes.add('es-mx');
  }
  return Array.from(codes).join(',');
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
  if (/\b720p\b/i.test(text)) return { label: '720p', px: 720 };
  if (/\b(?:480p|576p|360p|dvdrip|sd)\b/i.test(text)) return { label: 'SD', px: 480 };
  const withoutAudioHd = text.replace(/\b(?:dts[-.\s]?hd|hd[-.\s]?(?:audio|ma|hra)|truehd)\b/gi, ' ');
  if (/\bhd\b/i.test(withoutAudioHd)) return { label: '720p', px: 720 };
  return { label: 'Unknown', px: 0 };
}

export function parseSeeders(text: string): number | null {
  const m =
    /(?:(?:👤|👥|🌱|⬆️)\s*|seeders?[:\s]+|\bS:\s*)(\d{1,3}(?:,\d{3})+|\d{1,6})|(\d{1,3}(?:,\d{3})+|\d{1,6})\s*seeders?\b/i.exec(
      text,
    );
  if (!m) return null;
  const raw = (m[1] ?? m[2] ?? '').replace(/,/g, '');
  const n = Number(raw);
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
  // Explicit uncached markers (e.g. [TB download], ⏳, ⬇️, Uncached) take priority over everything
  // unless an explicit cached marker (+ / ⚡ / Instant / Your Media) is present.
  let cachedMatch: { provider: string } | null = null;
  for (const pat of CACHED_DEBRID_PATTERNS) {
    if (pat.regex.test(combinedText)) {
      cachedMatch = { provider: pat.provider };
      break;
    }
  }
  if (cachedMatch) {
    const provider =
      cachedMatch.provider === 'Cached' && isTorBoxStream(stream, combinedText)
        ? 'TB+'
        : cachedMatch.provider;
    return { isCached: true, isUncached: false, provider };
  }
  if (UNCACHED_DEBRID_REGEX.test(combinedText)) {
    return { isCached: false, isUncached: true };
  }
  // A Debrid resolver URL without any cached (+/⚡/Instant) badge is uncached or unknown-cache:
  // never misclassify it as "Direct HTTP" (which would trigger unwanted download slots on probe!).
  if (isDebridResolverUrl(stream.url, combinedText)) {
    return { isCached: false, isUncached: true };
  }
  // Direct HTTPS URL without a torrent infoHash or Debrid resolver is an instant direct HTTP stream
  if (
    typeof stream.url === 'string' &&
    /^https?:\/\//i.test(stream.url) &&
    !stream.infoHash
  ) {
    return { isCached: true, isUncached: false, provider: 'Direct HTTP' };
  }
  return { isCached: false, isUncached: false };
}

/**
 * Determines whether a stream can be safely header-probed / prewarmed without exhausting
 * Debrid or TorBox active/queued download slots.
 * - `skip-uncached`: NEVER probe or prewarm (queues downloads).
 * - `torbox-hint-only`: Cached `[TB+]` only; NEVER passively prewarm; ONLY allow 1-by-1
 *   sequential header probing on streams with subtitle hints (explicit/likely) and early-stop.
 * - `debrid-throttled`: Cached non-TorBox Debrid (RD+/AD+/PM+); sequential early-stop.
 * - `direct-fast`: Plain direct HTTP CDN stream.
 */
export function classifyStreamProbePolicy(
  stream: StremioStreamRaw,
  combinedText?: string,
): StreamProbePolicy {
  const text = combinedText ?? buildStreamCombinedText(stream);
  const debrid = detectCachedDebrid(stream, text);
  if (debrid.isUncached) {
    return 'skip-uncached';
  }
  if (isTorBoxStream(stream, text)) {
    return 'torbox-hint-only';
  }
  if (isDebridResolverUrl(stream.url, text)) {
    return 'debrid-throttled';
  }
  return 'direct-fast';
}

/**
 * Classifies how likely a stream is to contain embedded subtitles in `preferredSubLang`
 * purely from metadata/filename/addon hints (0 network requests).
 * - `explicit`: Addon subtitle list or title/filename explicitly names the preferred language.
 * - `likely`: Multi-sub release, major global streaming WEB-DL (NF/ATVP/DSNP/AMZN/HMAX), or
 *   trusted multi-language release group (SubsPlease, Erai-raws, FLUX, NTb, etc.).
 * - `none`: No subtitle hint present.
 */
export function classifySubtitleHintTier(
  stream: StremioStreamRaw,
  combinedText: string,
  preferredSubLang: string,
): {
  tier: RankedStream['subHintTier'];
  reason?: string;
  hasPreferredSubHint: boolean;
  hasMultiSubHint: boolean;
  isMajorStreamingWebDl: boolean;
} {
  const langSpec = getLanguageSpec(preferredSubLang);
  const normText = combinedText.replace(/_/g, ' ');
  const addonSubHint =
    Array.isArray(stream.subtitles) &&
    stream.subtitles.some((sub) =>
      matchesPreferredLanguage({ language: sub?.lang ?? '', title: sub?.id ?? '' }, langSpec.code),
    );
  const textLangHint = langSpec.textPatterns.some((re) => re.test(normText));
  const hasPreferredSubHint = addonSubHint || textLangHint;
  const hasMultiSubHint = MULTI_SUB_PATTERNS.some((re) => re.test(normText));
  const majorStreaming = detectMajorStreamingWebDlPlatform(normText);
  const isMajorStreamingWebDl = Boolean(majorStreaming?.isWebDl);

  if (hasPreferredSubHint) {
    return {
      tier: 'explicit',
      reason: addonSubHint ? 'Addon Sub Metadata' : `${langSpec.label.split(' ')[0]} Hint`,
      hasPreferredSubHint,
      hasMultiSubHint,
      isMajorStreamingWebDl,
    };
  }
  if (majorStreaming) {
    return {
      tier: 'likely',
      reason: majorStreaming.isWebDl
        ? `${majorStreaming.platform} WEB-DL`
        : `${majorStreaming.platform} Multi-Sub`,
      hasPreferredSubHint,
      hasMultiSubHint: hasMultiSubHint || majorStreaming.isWebDl,
      isMajorStreamingWebDl,
    };
  }
  if (hasMultiSubHint) {
    return {
      tier: 'likely',
      reason: 'Multi-Sub Release',
      hasPreferredSubHint,
      hasMultiSubHint,
      isMajorStreamingWebDl,
    };
  }
  if (LIKELY_STREAMING_SUB_REGEX.test(normText)) {
    return {
      tier: 'likely',
      reason: 'Streaming WEB-DL / Multi-Lang',
      hasPreferredSubHint,
      hasMultiSubHint,
      isMajorStreamingWebDl,
    };
  }
  return {
    tier: 'none',
    hasPreferredSubHint,
    hasMultiSubHint,
    isMajorStreamingWebDl,
  };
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
    const combinedText = buildStreamCombinedText(stream);

    const res = parseResolution(combinedText);
    const seeders = parseSeeders(combinedText);
    const size = parseSize(combinedText, stream.behaviorHints?.videoSize);
    const codec = parseCodec(combinedText);
    const isHdr = /\b(?:hdr10\+?|hdr|dolby\s*vision|\bdv\b)\b/i.test(combinedText);
    const debrid = detectCachedDebrid(stream, combinedText);

    const hintInfo = classifySubtitleHintTier(stream, combinedText, langSpec.code);
    const { hasPreferredSubHint, hasMultiSubHint } = hintInfo;

    const probedSubtitles = options.probedSubtitlesById?.get(id);
    const matchingProbed = probedSubtitles
      ? probedSubtitles.filter((t) => matchesPreferredLanguage(t, langSpec.code))
      : [];
    const hasVerifiedPreferredSub = matchingProbed.length > 0;
    const hasVerifiedPreferredAss = matchingProbed.some((t) => t.isAss);

    const isCamJunk = /\b(?:cam|hdcam|hdts|telesync|telecine|tsrip|screener|workprint)\b/i.test(
      combinedText,
    );
    const isHealthy =
      !isCamJunk &&
      !debrid.isUncached &&
      (debrid.isCached || (seeders !== null && seeders >= 5));

    let score = 0;
    const reasons: string[] = [];

    // 1. Embedded preferred-language subtitles FIRST — but ONLY override quality/health when
    //    the stream itself is actually playable & healthy (never let a 1-seeder or CAM rip win #1!).
    if (hasVerifiedPreferredSub) {
      score += isHealthy ? 1600 : 180;
      if (hasVerifiedPreferredAss) {
        score += isHealthy ? 150 : 25;
        reasons.push(`Embedded ${langSpec.label.split(' ')[0]} (ASS)`);
      } else {
        reasons.push(`Embedded ${langSpec.label.split(' ')[0]}`);
      }
    } else if (probedSubtitles !== undefined) {
      // Confirmed by EBML/MP4 header probe NOT to contain preferred embedded subtitles:
      // simply strip any unverified hint bonus without penalizing healthy streams below unprobed torrents.
    } else if (isHealthy && hasPreferredSubHint) {
      score += 95;
      reasons.push(`${langSpec.label.split(' ')[0]} Hint`);
    } else if (isHealthy && hintInfo.isMajorStreamingWebDl) {
      score += 60;
      reasons.push(hintInfo.reason ?? 'Streaming WEB-DL');
    } else if (isHealthy && hasMultiSubHint) {
      score += 45;
      reasons.push('Multi-Sub Release');
    } else if (isHealthy && hintInfo.tier === 'likely') {
      score += 35;
      reasons.push(hintInfo.reason ?? 'Likely Multi-Sub');
    }

    // 2. Stream health & swarm popularity: Cached debrid + high seeders > low-seeder / dead / uncached
    if (debrid.isCached) {
      score += options.preferCachedDebrid ? 420 : 180;
      reasons.push(debrid.provider === 'Direct HTTP' ? 'Direct Stream' : `Cached ${debrid.provider}`);
      // Prioritize high-seeder releases on cached Debrid too: popular releases are faster,
      // reliably cached, properly muxed, and match external subtitles with zero drift.
      if (seeders !== null) {
        if (seeders === 0) {
          score -= 90;
          reasons.push('0 Seeders');
        } else if (seeders === 1) {
          score -= 55;
          reasons.push('1 Seeder');
        } else if (seeders <= 4) {
          score -= 20;
        } else {
          score += Math.min(280, Math.round(Math.log10(seeders + 1) * 90));
        }
      }
    } else if (debrid.isUncached) {
      score -= 850;
      reasons.push('Uncached');
      if (seeders !== null && seeders >= 5) {
        score += Math.min(120, Math.round(Math.log10(seeders + 1) * 40));
      }
    } else if (seeders !== null) {
      if (seeders === 0) {
        score -= 750;
        reasons.push('0 Seeders');
      } else if (seeders === 1) {
        score -= 520;
        reasons.push('1 Seeder');
      } else if (seeders <= 3) {
        score -= 340;
        reasons.push('Low Seeders');
      } else if (seeders <= 7) {
        score -= 150;
        reasons.push('Low Seeders');
      } else {
        score += Math.min(440, Math.round(Math.log10(seeders + 1) * 145));
      }
    } else {
      // Uncached torrent without seeder count metadata
      score -= 90;
    }

    // 3. Resolution & video quality (strong preference for 4K / 1080p, penalize SD / Unknown)
    if (res.px >= 2160) {
      score += 260;
      reasons.push('4K');
    } else if (res.px >= 1080) {
      score += 240;
      reasons.push('1080p');
    } else if (res.px >= 720) {
      score += 110;
      reasons.push('720p');
    } else if (res.px > 0) {
      score -= 220;
      reasons.push('SD');
    } else {
      score -= 80;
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
      score += 25;
    }

    // Smart streaming size sanity: penalize massive 65+ GB remuxes (slow start/buffering) and tiny low-bitrate encodes
    if (size.bytes !== null) {
      const gb = size.bytes / (1024 ** 3);
      if (gb >= 65) {
        score -= 55;
      } else if (res.px >= 1080 && gb < 0.2) {
        score -= 120;
      } else if (res.px >= 720 && gb < 0.08) {
        score -= 90;
      }
    }

    // Strongly penalize cam/ts/screener junk
    if (isCamJunk) {
      score -= 800;
      reasons.push('CAM/TS');
    }

    // When NOT using libmpv, slight preference for web-friendly AAC/Opus audio over AC3/DTS
    if (!options.usingLibmpv && /\b(?:dts|truehd|atmos|ac3|eac3|ddp?5\.1)\b/i.test(combinedText)) {
      score -= 25;
    }

    // Bonus for continuity with the current episode's bingeGroup / addon (for Next-Episode Preloader)
    if (
      isHealthy &&
      options.preferredBingeGroup &&
      stream.behaviorHints?.bingeGroup &&
      stream.behaviorHints.bingeGroup === options.preferredBingeGroup
    ) {
      score += 260;
    }
    if (isHealthy && options.preferredAddonId && stream.addonId === options.preferredAddonId) {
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
      subHintTier: hintInfo.tier,
      subHintReason: hintInfo.reason,
      probedSubtitles,
      hasVerifiedPreferredSub,
      hasVerifiedPreferredAss,
      isHealthy,
      reasons,
    });
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/**
 * Pure-TypeScript RFC 1950 zlib stored-block wrapper (works identically in Node and Browser).
 * Matches `stremio-core` `flate2::write::ZlibEncoder::new(Vec::new(), Compression::none())`,
 * which Stremio Web's `ZlibDecoder` expects on `#/player/<encodedStream>/...`.
 */
export function encodeZlibStoredBytes(data: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const numBlocks = Math.max(1, Math.ceil(data.length / MAX_BLOCK));
  const out = new Uint8Array(2 + data.length + numBlocks * 5 + 4);
  let pos = 0;

  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (no dict, fastest; 0x7801 % 31 === 0)
  out[pos++] = 0x78;
  out[pos++] = 0x01;

  // RFC 1951 stored (uncompressed) deflate blocks
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const len = Math.min(MAX_BLOCK, data.length - offset);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    out[pos++] = isFinal; // BFINAL | BTYPE=00 (stored)
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(data.subarray(offset, offset + len), pos);
      pos += len;
      offset += len;
    }
  }

  // Adler-32 checksum (big-endian)
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < data.length; i++) {
    s1 = (s1 + data[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  out[pos++] = (adler >>> 24) & 0xff;
  out[pos++] = (adler >>> 16) & 0xff;
  out[pos++] = (adler >>> 8) & 0xff;
  out[pos++] = adler & 0xff;

  return out;
}

/**
 * Builds a Stremio Web `#/player/...` URL so Stremio Web loads a specific stream directly.
 * Route format in stremio-web:
 *   #/player/<zlib+base64 stream>/<streamTransportUrl>/<metaTransportUrl>/<type>/<metaId>/<videoId>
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

  const jsonBytes = new TextEncoder().encode(JSON.stringify(cleanStream));
  const zlibBytes = encodeZlibStoredBytes(jsonBytes);

  let streamBase64: string;
  if (typeof Buffer !== 'undefined') {
    streamBase64 = Buffer.from(zlibBytes.buffer, zlibBytes.byteOffset, zlibBytes.byteLength).toString(
      'base64',
    );
  } else {
    let bin = '';
    for (let i = 0; i < zlibBytes.length; i++) {
      bin += String.fromCharCode(zlibBytes[i]);
    }
    streamBase64 = btoa(bin);
  }

  const streamTransport = encodeURIComponent(
    params.addonTransportUrl ??
      params.stream.addonTransportUrl ??
      'https://v3-cinemeta.strem.io/manifest.json',
  );
  const metaTransport = encodeURIComponent('https://v3-cinemeta.strem.io/manifest.json');
  return `#/player/${encodeURIComponent(streamBase64)}/${streamTransport}/${metaTransport}/${encodeURIComponent(params.type)}/${encodeURIComponent(params.imdbId)}/${encodeURIComponent(params.videoId)}`;
}
