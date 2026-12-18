import type { SubtitleStylePresetId } from './types';

export interface SubtitlePresetDefinition {
  id: SubtitleStylePresetId;
  name: string;
  description: string;
  fontFamily: string;
  mpvAssOverride: 'no' | 'yes';
  mpvProps: Record<string, string>;
  buildCss: () => string;
}

const HTML_CUE_SELECTOR = [
  '[class*="subtitles-cue"]',
  '[class*="subtitle-cue"]',
  '[class*="html-subtitles"] span',
  '[class*="html-subtitles"] div',
  '[class*="subtitles-renderer"] span',
  '[class*="subtitles-container"] [class*="cue"]',
  '[class*="subtitles-layer"] span',
].join(', ');

export const SUBTITLE_PRESETS: Record<SubtitleStylePresetId, SubtitlePresetDefinition> = {
  default: {
    id: 'default',
    name: 'Stremio Default',
    description: 'Unmodified native Stremio subtitle styling.',
    fontFamily: 'inherit',
    mpvAssOverride: 'no',
    mpvProps: {
      'sub-font': 'sans-serif',
      'sub-color': '#FFFFFFFF',
      'sub-border-color': '#FF000000',
      'sub-border-size': '2.5',
      'sub-shadow-offset': '0',
      'sub-shadow-color': '#80000000',
      'sub-back-color': '#00000000',
      'sub-bold': 'no',
    },
    buildCss: () => '',
  },

  arabic_cinema: {
    id: 'arabic_cinema',
    name: 'Arabic Cinema',
    description: 'Cairo Bold, crisp white with soft outline, drop shadow, and generous Arabic line height.',
    fontFamily: '"SE Cairo", "Cairo", "SE Tajawal", "Tajawal", "Segoe UI", Tahoma, Arial, sans-serif',
    mpvAssOverride: 'yes',
    mpvProps: {
      'sub-font': 'Cairo',
      'sub-color': '#FFFFFFFF',
      'sub-border-color': '#E6000000',
      'sub-border-size': '2.8',
      'sub-shadow-offset': '1.6',
      'sub-shadow-color': '#B0000000',
      'sub-back-color': '#00000000',
      'sub-bold': 'yes',
    },
    buildCss: () => `
      ${HTML_CUE_SELECTOR} {
        font-family: "SE Cairo", "Cairo", "SE Tajawal", "Tajawal", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background: transparent !important;
        line-height: 1.48 !important;
        letter-spacing: 0 !important;
        unicode-bidi: plaintext !important;
        text-shadow:
          0 0 4px rgba(0, 0, 0, 0.96),
          0 2px 6px rgba(0, 0, 0, 0.92),
          1px 1px 0 rgba(0, 0, 0, 0.95),
          -1px -1px 0 rgba(0, 0, 0, 0.95),
          1px -1px 0 rgba(0, 0, 0, 0.95),
          -1px 1px 0 rgba(0, 0, 0, 0.95) !important;
      }
      video::cue {
        font-family: "SE Cairo", "Cairo", "SE Tajawal", "Tajawal", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background-color: transparent !important;
        line-height: 1.48 !important;
        unicode-bidi: plaintext !important;
        text-shadow: 0 2px 6px rgba(0, 0, 0, 0.95), 0 0 3px #000 !important;
      }
    `,
  },

  arabic_pill: {
    id: 'arabic_pill',
    name: 'Arabic Glass Pill',
    description: 'Tajawal Bold inside a sleek translucent dark glass pill — ultra-readable on bright anime scenes.',
    fontFamily: '"SE Tajawal", "Tajawal", "SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif',
    mpvAssOverride: 'yes',
    mpvProps: {
      'sub-font': 'Tajawal',
      'sub-color': '#FFFFFFFF',
      'sub-border-color': '#00000000',
      'sub-border-size': '0',
      'sub-shadow-offset': '0',
      'sub-shadow-color': '#00000000',
      'sub-back-color': '#BC0A0A12',
      'sub-bold': 'yes',
    },
    buildCss: () => `
      ${HTML_CUE_SELECTOR} {
        font-family: "SE Tajawal", "Tajawal", "SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background: rgba(10, 10, 18, 0.74) !important;
        border-radius: 8px !important;
        padding: 3px 14px !important;
        line-height: 1.5 !important;
        unicode-bidi: plaintext !important;
        box-decoration-break: clone !important;
        -webkit-box-decoration-break: clone !important;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.75) !important;
      }
      video::cue {
        font-family: "SE Tajawal", "Tajawal", "SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background-color: rgba(10, 10, 18, 0.74) !important;
        line-height: 1.5 !important;
        unicode-bidi: plaintext !important;
      }
    `,
  },

  netflix_yellow: {
    id: 'netflix_yellow',
    name: 'Cinema Yellow',
    description: 'Warm cinema yellow (#FDE047) with bold black outline and drop shadow.',
    fontFamily: '"SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif',
    mpvAssOverride: 'yes',
    mpvProps: {
      'sub-font': 'Cairo',
      'sub-color': '#FFFDE047',
      'sub-border-color': '#FF000000',
      'sub-border-size': '3.0',
      'sub-shadow-offset': '1.8',
      'sub-shadow-color': '#C0000000',
      'sub-back-color': '#00000000',
      'sub-bold': 'yes',
    },
    buildCss: () => `
      ${HTML_CUE_SELECTOR} {
        font-family: "SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #fde047 !important;
        background: transparent !important;
        line-height: 1.45 !important;
        unicode-bidi: plaintext !important;
        text-shadow:
          0 2px 6px rgba(0, 0, 0, 0.96),
          1.2px 1.2px 0 #000,
          -1.2px -1.2px 0 #000,
          1.2px -1.2px 0 #000,
          -1.2px 1.2px 0 #000 !important;
      }
      video::cue {
        font-family: "SE Cairo", "Cairo", "Segoe UI", Tahoma, Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #fde047 !important;
        background-color: transparent !important;
        line-height: 1.45 !important;
        unicode-bidi: plaintext !important;
        text-shadow: 0 2px 6px #000 !important;
      }
    `,
  },

  clean_minimal: {
    id: 'clean_minimal',
    name: 'Clean White Minimal',
    description: 'Lightweight clean white typography with soft ambient shadow and zero box.',
    fontFamily: '"Segoe UI", "SE Cairo", "Cairo", Tahoma, Arial, sans-serif',
    mpvAssOverride: 'yes',
    mpvProps: {
      'sub-font': 'Segoe UI',
      'sub-color': '#F5FFFFFF',
      'sub-border-color': '#B8000000',
      'sub-border-size': '1.8',
      'sub-shadow-offset': '1.2',
      'sub-shadow-color': '#90000000',
      'sub-back-color': '#00000000',
      'sub-bold': 'no',
    },
    buildCss: () => `
      ${HTML_CUE_SELECTOR} {
        font-family: "Segoe UI", "SE Cairo", "Cairo", Tahoma, Arial, sans-serif !important;
        font-weight: 600 !important;
        color: rgba(255, 255, 255, 0.96) !important;
        background: transparent !important;
        line-height: 1.42 !important;
        unicode-bidi: plaintext !important;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.92), 0 0 8px rgba(0, 0, 0, 0.65) !important;
      }
      video::cue {
        font-family: "Segoe UI", "SE Cairo", "Cairo", Tahoma, Arial, sans-serif !important;
        font-weight: 600 !important;
        color: rgba(255, 255, 255, 0.96) !important;
        background-color: transparent !important;
        unicode-bidi: plaintext !important;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.92) !important;
      }
    `,
  },

  high_contrast: {
    id: 'high_contrast',
    name: 'High Contrast Box',
    description: 'Large bold white text on an 88% solid black bar for maximum legibility.',
    fontFamily: '"SE Tajawal", "Tajawal", "SE Cairo", "Cairo", Arial, sans-serif',
    mpvAssOverride: 'yes',
    mpvProps: {
      'sub-font': 'Tajawal',
      'sub-color': '#FFFFFFFF',
      'sub-border-color': '#00000000',
      'sub-border-size': '0',
      'sub-shadow-offset': '0',
      'sub-shadow-color': '#00000000',
      'sub-back-color': '#E0000000',
      'sub-bold': 'yes',
    },
    buildCss: () => `
      ${HTML_CUE_SELECTOR} {
        font-family: "SE Tajawal", "Tajawal", "SE Cairo", "Cairo", Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background: rgba(0, 0, 0, 0.88) !important;
        border-radius: 4px !important;
        padding: 4px 12px !important;
        line-height: 1.52 !important;
        unicode-bidi: plaintext !important;
        box-decoration-break: clone !important;
        -webkit-box-decoration-break: clone !important;
      }
      video::cue {
        font-family: "SE Tajawal", "Tajawal", "SE Cairo", "Cairo", Arial, sans-serif !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        background-color: rgba(0, 0, 0, 0.88) !important;
        line-height: 1.52 !important;
        unicode-bidi: plaintext !important;
      }
    `,
  },
};

export const SUBTITLE_PRESET_LIST: SubtitlePresetDefinition[] = [
  SUBTITLE_PRESETS.default,
  SUBTITLE_PRESETS.arabic_cinema,
  SUBTITLE_PRESETS.arabic_pill,
  SUBTITLE_PRESETS.netflix_yellow,
  SUBTITLE_PRESETS.clean_minimal,
  SUBTITLE_PRESETS.high_contrast,
];

export function getSubtitlePreset(id: SubtitleStylePresetId | string | undefined): SubtitlePresetDefinition {
  if (id && Object.prototype.hasOwnProperty.call(SUBTITLE_PRESETS, id)) {
    return SUBTITLE_PRESETS[id as SubtitleStylePresetId];
  }
  return SUBTITLE_PRESETS.arabic_cinema;
}
