import { describe, expect, it } from 'vitest';
import { sanitizeReleaseNotes } from '../src/shared/updateHelpers';

describe('sanitizeReleaseNotes', () => {
  it('strips HTML tags and decodes common entities cleanly', () => {
    const html = '<p>Fixed <b>ASS</b> &amp; subtitles</p><ul><li>Faster startup</li><li>Skip &quot;Intro&quot;</li></ul>';
    expect(sanitizeReleaseNotes(html)).toBe('Fixed ASS & subtitles\nFaster startup\nSkip "Intro"');
  });

  it('handles electron-updater array release notes and truncates long text', () => {
    expect(sanitizeReleaseNotes([{ note: 'First fix' }, { note: 'Second fix' }])).toBe(
      'First fix\nSecond fix',
    );
    const longText = 'A'.repeat(400);
    const result = sanitizeReleaseNotes(longText)!;
    expect(result.length).toBeLessThanOrEqual(260);
    expect(result.endsWith('...')).toBe(true);
  });

  it('returns undefined for empty or whitespace-only notes', () => {
    expect(sanitizeReleaseNotes('')).toBeUndefined();
    expect(sanitizeReleaseNotes(null)).toBeUndefined();
    expect(sanitizeReleaseNotes('<p>   </p>')).toBeUndefined();
  });
});
