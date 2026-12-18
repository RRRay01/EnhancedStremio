/**
 * Pure color and palette derivation helpers for matching Stremio Web's live theme 1:1
 * (Default Dark, Christmas Pine/Gold, OLED Black, or any custom user theme).
 */

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface StremioThemeTokens {
  /** Main canvas background matching Stremio Web's active route background */
  bgCanvas: string;
  /** Soft borderless translucent card surface (like Stremio Settings cards) */
  bgSurface: string;
  /** Slightly brighter surface for controls, pills, dropdowns, and active rail items */
  bgControl: string;
  /** Hover surface for pills and rows */
  bgHover: string;
  /** Subtle divider line inside dense lists */
  borderSubtle: string;
  /** Primary accent color (e.g. Stremio gold #f3c969 or Stremio purple #7b5bf5) */
  accent: string;
  /** Hover tint of primary accent */
  accentHover: string;
  /** Soft translucent fill of primary accent */
  accentSoft: string;
  /** Readable text color on top of primary accent pill buttons */
  accentInk: string;
  /** Toggle ON track color (matches Stremio's native switch accent) */
  toggleOn: string;
  /** Toggle knob color when ON */
  toggleKnobOn: string;
  /** Primary body font stack inherited from Stremio Web */
  fontFamily: string;
}

export const DEFAULT_STREMIO_PALETTE: StremioThemeTokens = {
  bgCanvas: '#0c0b11',
  bgSurface: 'rgba(255, 255, 255, 0.055)',
  bgControl: 'rgba(255, 255, 255, 0.085)',
  bgHover: 'rgba(255, 255, 255, 0.12)',
  borderSubtle: 'rgba(255, 255, 255, 0.07)',
  accent: '#7b5bf5',
  accentHover: '#8e73f7',
  accentSoft: 'rgba(123, 91, 245, 0.16)',
  accentInk: '#ffffff',
  toggleOn: '#7b5bf5',
  toggleKnobOn: '#ffffff',
  fontFamily: "'Plus Jakarta Sans', 'DM Sans', system-ui, -apple-system, sans-serif",
};

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * Parses CSS hex (`#rgb`, `#rrggbb`, `#rrggbbaa`) or `rgb(...)` / `rgba(...)` strings.
 * Returns null for transparent or unparseable colors.
 */
export function parseCssColor(input: string | null | undefined): RgbColor | null {
  if (!input) return null;
  const trimmed = input.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'none' || trimmed === 'inherit') {
    return null;
  }

  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
      };
    }
    if (hex.length === 8) {
      const alpha = parseInt(hex.slice(6, 8), 16) / 255;
      if (alpha < 0.05) return null;
    }
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
    };
  }

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/,
  );
  if (rgbMatch) {
    const alpha = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    if (!Number.isFinite(alpha) || alpha < 0.05) return null;
    return {
      r: clampByte(Number(rgbMatch[1])),
      g: clampByte(Number(rgbMatch[2])),
      b: clampByte(Number(rgbMatch[3])),
    };
  }

  return null;
}

export function rgbToHex(c: RgbColor): string {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${toHex(c.r)}${toHex(c.g)}${toHex(c.b)}`;
}

export function rgbaString(c: RgbColor, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${clampByte(c.r)}, ${clampByte(c.g)}, ${clampByte(c.b)}, ${Number(a.toFixed(3))})`;
}

/**
 * Relative luminance (WCAG 2.1) in [0, 1].
 */
export function getRelativeLuminance(c: RgbColor): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

/**
 * Returns `#141414` for bright accents (like Stremio Christmas warm gold `#f3c969`)
 * and `#ffffff` for deep accents (like Stremio default purple `#7b5bf5`).
 */
export function getContrastingInk(accent: RgbColor): string {
  return getRelativeLuminance(accent) > 0.34 ? '#141414' : '#ffffff';
}

export function brightenColor(c: RgbColor, amount = 0.12): RgbColor {
  return {
    r: clampByte(c.r + (255 - c.r) * amount),
    g: clampByte(c.g + (255 - c.g) * amount),
    b: clampByte(c.b + (255 - c.b) * amount),
  };
}

/**
 * Checks whether a parsed color is reasonably chromatic (not pure black/white/grey)
 * so we don't accidentally adopt a neutral white text color as the accent color.
 */
export function isChromaticColor(c: RgbColor): boolean {
  const max = Math.max(c.r, c.g, c.b);
  const min = Math.min(c.r, c.g, c.b);
  return max - min >= 24;
}

/**
 * Detects Stremio's seasonal pine-green background (e.g. "Default (Christmas)" theme
 * where green > red and green >= blue) so toggles and warm gold accents match 1:1
 * even when CSS custom properties aren't directly exposed.
 */
export function isGreenishCanvas(bg: RgbColor): boolean {
  return bg.g >= 20 && bg.g - bg.r >= 8 && bg.g >= bg.b - 2;
}

/**
 * Extracts a usable dark/solid RGB color from either a solid CSS color or a CSS
 * `linear-gradient(...)` / `radial-gradient(...)` string.
 */
export function extractColorFromCssBackground(input: string | null | undefined): RgbColor | null {
  if (!input) return null;
  const direct = parseCssColor(input);
  if (direct) return direct;

  const trimmed = input.trim();
  if (!trimmed || trimmed === 'none') return null;

  const matches = trimmed.match(/(?:rgba?\([^)]+\)|#[0-9a-fA-F]{3,8})/g);
  if (!matches) return null;

  for (const token of matches) {
    const parsed = parseCssColor(token);
    if (parsed && getRelativeLuminance(parsed) < 0.25) {
      return parsed;
    }
  }
  return null;
}

export interface SampledStremioStyles {
  canvasBg?: string | null;
  primaryAccent?: string | null;
  secondaryAccent?: string | null;
  surfaceOverlay?: string | null;
  fontFamily?: string | null;
  themeNameHint?: string | null;
}

/**
 * Provides accurate palette hints for Stremio Web's built-in named themes when
 * Stremio doesn't expose raw CSS variables on `:root` (e.g., seasonal Christmas theme).
 */
export function inferThemeFromName(
  themeName: string | null | undefined,
): Pick<SampledStremioStyles, 'canvasBg' | 'primaryAccent' | 'secondaryAccent'> | null {
  if (!themeName) return null;
  const lower = themeName.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes('christmas') || lower.includes('holiday') || lower.includes('winter')) {
    return {
      canvasBg: '#0c1f1c',
      primaryAccent: '#f3c969',
      secondaryAccent: '#e0434e',
    };
  }
  if (lower.includes('ocean')) {
    return {
      canvasBg: '#0b1826',
      primaryAccent: '#38bdf8',
      secondaryAccent: '#38bdf8',
    };
  }
  if (lower.includes('lime')) {
    return {
      canvasBg: '#0e1a12',
      primaryAccent: '#84cc16',
      secondaryAccent: '#84cc16',
    };
  }
  if (lower.includes('vulcano') || lower.includes('volcano')) {
    return {
      canvasBg: '#1b0f0e',
      primaryAccent: '#f97316',
      secondaryAccent: '#ef4444',
    };
  }
  if (lower.includes('blueberry')) {
    return {
      canvasBg: '#101224',
      primaryAccent: '#6366f1',
      secondaryAccent: '#6366f1',
    };
  }
  return null;
}

/**
 * Derives a complete, high-contrast Stremio-matched palette from sampled live DOM colors.
 */
export function deriveStremioThemeTokens(sample: SampledStremioStyles): StremioThemeTokens {
  const hint = inferThemeFromName(sample.themeNameHint);

  const parsedBg =
    extractColorFromCssBackground(sample.canvasBg) ??
    extractColorFromCssBackground(hint?.canvasBg);
  // Only trust dark backgrounds (Stremio Web is always dark); ignore stray white defaults
  const bgRgb: RgbColor =
    parsedBg && getRelativeLuminance(parsedBg) < 0.25 ? parsedBg : { r: 12, g: 11, b: 17 };

  const greenish = isGreenishCanvas(bgRgb);

  const parsedAccent = parseCssColor(sample.primaryAccent);
  const parsedHintAccent = parseCssColor(hint?.primaryAccent);
  const accentRgb: RgbColor =
    parsedAccent && isChromaticColor(parsedAccent)
      ? parsedAccent
      : parsedHintAccent && isChromaticColor(parsedHintAccent)
        ? parsedHintAccent
        : greenish
          ? { r: 243, g: 201, b: 105 } // Stremio Christmas warm gold (#f3c969)
          : { r: 123, g: 91, b: 245 }; // Stremio default purple (#7b5bf5)

  const parsedSecondary = parseCssColor(sample.secondaryAccent);
  const parsedHintSecondary = parseCssColor(hint?.secondaryAccent);
  const toggleRgb: RgbColor =
    parsedSecondary && isChromaticColor(parsedSecondary)
      ? parsedSecondary
      : parsedHintSecondary && isChromaticColor(parsedHintSecondary)
        ? parsedHintSecondary
        : greenish
          ? { r: 224, g: 67, b: 78 } // Stremio Christmas crimson-coral toggle (#e0434e)
          : accentRgb;

  const cleanFont = sample.fontFamily?.trim();

  return {
    bgCanvas: rgbToHex(bgRgb),
    bgSurface: sample.surfaceOverlay?.trim() || 'rgba(255, 255, 255, 0.065)',
    bgControl: 'rgba(255, 255, 255, 0.1)',
    bgHover: 'rgba(255, 255, 255, 0.15)',
    borderSubtle: 'rgba(255, 255, 255, 0.08)',
    accent: rgbToHex(accentRgb),
    accentHover: rgbToHex(brightenColor(accentRgb, 0.14)),
    accentSoft: rgbaString(accentRgb, 0.18),
    accentInk: getContrastingInk(accentRgb),
    toggleOn: rgbToHex(toggleRgb),
    toggleKnobOn: '#ffffff',
    fontFamily:
      cleanFont && cleanFont !== 'serif' && cleanFont !== 'Times New Roman'
        ? cleanFont
        : DEFAULT_STREMIO_PALETTE.fontFamily,
  };
}
