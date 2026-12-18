import { describe, expect, it } from 'vitest';
import {
  brightenColor,
  deriveStremioThemeTokens,
  extractColorFromCssBackground,
  getContrastingInk,
  getRelativeLuminance,
  inferThemeFromName,
  isChromaticColor,
  isGreenishCanvas,
  parseCssColor,
  rgbToHex,
  rgbaString,
} from '../src/shared/stremioThemePalette';

describe('stremioThemePalette', () => {
  it('parses hex, rgb, and rgba CSS color strings safely', () => {
    expect(parseCssColor('#0c1f1c')).toEqual({ r: 12, g: 31, b: 28 });
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseCssColor('rgb(243, 201, 105)')).toEqual({ r: 243, g: 201, b: 105 });
    expect(parseCssColor('rgba(224, 67, 78, 0.5)')).toEqual({ r: 224, g: 67, b: 78 });
    expect(parseCssColor('rgba(0, 0, 0, 0)')).toBeNull();
    expect(parseCssColor('transparent')).toBeNull();
    expect(parseCssColor('')).toBeNull();
    expect(parseCssColor('not-a-color')).toBeNull();
  });

  it('extracts dark background colors from CSS linear and radial gradients', () => {
    expect(
      extractColorFromCssBackground(
        'linear-gradient(160deg, rgb(16, 42, 37) 0%, rgb(11, 30, 27) 100%)',
      ),
    ).toEqual({ r: 16, g: 42, b: 37 });
    expect(
      extractColorFromCssBackground('radial-gradient(circle, rgba(255,255,255,0.2), #0c1f1c)'),
    ).toEqual({ r: 12, g: 31, b: 28 });
    expect(extractColorFromCssBackground('none')).toBeNull();
  });

  it('infers built-in Stremio theme palettes from theme name hints', () => {
    const xmas = inferThemeFromName('Default (Christmas)');
    expect(xmas?.canvasBg).toBe('#0c1f1c');
    expect(xmas?.primaryAccent).toBe('#f3c969');
    expect(xmas?.secondaryAccent).toBe('#e0434e');
    expect(inferThemeFromName('Ocean')?.primaryAccent).toBe('#38bdf8');
    expect(inferThemeFromName('Unknown')).toBeNull();

    const derived = deriveStremioThemeTokens({
      canvasBg: null,
      primaryAccent: null,
      secondaryAccent: null,
      themeNameHint: 'Default (Christmas)',
    });
    expect(derived.bgCanvas).toBe('#0c1f1c');
    expect(derived.accent).toBe('#f3c969');
    expect(derived.toggleOn).toBe('#e0434e');
  });

  it('computes hex, rgba, luminance, brightening, and contrasting ink', () => {
    expect(rgbToHex({ r: 243, g: 201, b: 105 })).toBe('#f3c969');
    expect(rgbaString({ r: 243, g: 201, b: 105 }, 0.25)).toBe('rgba(243, 201, 105, 0.25)');
    expect(getRelativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 3);
    expect(getRelativeLuminance({ r: 0, g: 0, b: 0 })).toBeCloseTo(0, 3);
    // Warm gold accent needs dark ink; deep purple accent needs white ink
    expect(getContrastingInk({ r: 243, g: 201, b: 105 })).toBe('#141414');
    expect(getContrastingInk({ r: 123, g: 91, b: 245 })).toBe('#ffffff');
    const brighter = brightenColor({ r: 200, g: 150, b: 80 }, 0.2);
    expect(brighter.r).toBeGreaterThan(200);
    expect(isChromaticColor({ r: 243, g: 201, b: 105 })).toBe(true);
    expect(isChromaticColor({ r: 255, g: 255, b: 255 })).toBe(false);
    expect(isGreenishCanvas({ r: 12, g: 31, b: 28 })).toBe(true);
    expect(isGreenishCanvas({ r: 12, g: 11, b: 17 })).toBe(false);
  });

  it('derives accurate tokens for Stremio Christmas pine-green & warm-gold theme', () => {
    const tokens = deriveStremioThemeTokens({
      canvasBg: '#0c1f1c',
      primaryAccent: '#f3c969',
      secondaryAccent: '#e0434e',
    });

    expect(tokens.bgCanvas).toBe('#0c1f1c');
    expect(tokens.accent).toBe('#f3c969');
    expect(tokens.accentInk).toBe('#141414');
    expect(tokens.toggleOn).toBe('#e0434e');
  });

  it('falls back to crimson toggle on Christmas pine-green canvas even if secondaryAccent is absent', () => {
    const tokens = deriveStremioThemeTokens({
      canvasBg: 'rgb(12, 31, 28)',
      primaryAccent: 'rgb(243, 201, 105)',
      secondaryAccent: null,
    });

    expect(tokens.bgCanvas).toBe('#0c1f1c');
    expect(tokens.accent).toBe('#f3c969');
    expect(tokens.toggleOn).toBe('#e0434e');
  });

  it('derives accurate tokens for Stremio Default dark purple theme', () => {
    const tokens = deriveStremioThemeTokens({
      canvasBg: '#0c0b11',
      primaryAccent: '#7b5bf5',
      secondaryAccent: '#22b365',
    });

    expect(tokens.bgCanvas).toBe('#0c0b11');
    expect(tokens.accent).toBe('#7b5bf5');
    expect(tokens.accentInk).toBe('#ffffff');
    expect(tokens.toggleOn).toBe('#22b365');
  });

  it('ignores non-dark canvas or achromatic accents and falls back safely', () => {
    const tokens = deriveStremioThemeTokens({
      canvasBg: '#ffffff',
      primaryAccent: '#ffffff',
      secondaryAccent: 'rgba(0,0,0,0)',
    });

    expect(tokens.bgCanvas).toBe('#0c0b11');
    expect(tokens.accent).toBe('#7b5bf5');
    expect(tokens.accentInk).toBe('#ffffff');
    expect(tokens.toggleOn).toBe('#7b5bf5');
  });
});
