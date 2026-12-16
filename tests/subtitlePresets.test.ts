import { describe, expect, it } from 'vitest';
import { getSubtitlePreset, SUBTITLE_PRESET_LIST } from '../src/shared/subtitlePresets';

describe('subtitlePresets', () => {
  it('exposes all 6 presets with valid mpv properties', () => {
    expect(SUBTITLE_PRESET_LIST).toHaveLength(6);
    for (const preset of SUBTITLE_PRESET_LIST) {
      expect(preset.name.length).toBeGreaterThan(2);
      expect(preset.mpvProps['sub-font']).toBeTruthy();
      expect(preset.mpvProps['sub-color']).toMatch(/^#[0-9A-F]{8}$/i);
    }
  });

  it('builds Arabic-optimized CSS with Cairo font and unicode-bidi plaintext', () => {
    const cinema = getSubtitlePreset('arabic_cinema');
    const css = cinema.buildCss();
    expect(css).toContain('SE Cairo');
    expect(css).toContain('unicode-bidi: plaintext');
    expect(css).toContain('line-height: 1.48');
  });

  it('returns empty CSS for native default preset and sets mpvAssOverride correctly', () => {
    expect(getSubtitlePreset('default').buildCss()).toBe('');
    expect(getSubtitlePreset('default').mpvAssOverride).toBe('no');
    for (const preset of SUBTITLE_PRESET_LIST) {
      if (preset.id !== 'default') {
        expect(preset.mpvAssOverride).toBe('yes');
      }
    }
  });
});
