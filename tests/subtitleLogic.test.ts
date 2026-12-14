import { describe, expect, it } from 'vitest';
import {
  computeCueLayout,
  offsetPercentToBottomLine,
  parseAssPositionTag,
  scaleAssFontSizes,
} from '../src/shared/subtitleLogic';

describe('parseAssPositionTag', () => {
  it('parses top-center {\\an8} and strips override tag block', () => {
    expect(parseAssPositionTag('{\\an8}ظهور تلاميذ كيوتو!!')).toEqual({
      cleanedText: 'ظهور تلاميذ كيوتو!!',
      zone: 'top',
      align: 'center',
      linePercent: undefined,
      posPercent: undefined,
    });
  });

  it('parses combined ASS tags with {\\an7} top-left and {\\pos(x,y)}', () => {
    const res = parseAssPositionTag('{\\an9\\pos(1600,150)}Sign Text');
    expect(res.cleanedText).toBe('Sign Text');
    expect(res.zone).toBe('top');
    expect(res.align).toBe('right');
    expect(res.posPercent).toBeGreaterThan(75);
    expect(res.linePercent).toBeLessThan(20);
  });

  it('leaves normal text and non-ASS brackets untouched', () => {
    expect(parseAssPositionTag('Hello [music] {note}')).toEqual({
      cleanedText: 'Hello [music] {note}',
      zone: undefined,
      align: undefined,
      linePercent: undefined,
      posPercent: undefined,
    });
  });
});

describe('computeCueLayout', () => {
  it('converts standard bottom cues to snapToLines=true negative lines so Chromium prevents overlaps', () => {
    const layout = computeCueLayout(
      { line: 'auto', snapToLines: true, position: 'auto' },
      10,
    );
    expect(layout.snapToLines).toBe(true);
    expect(layout.line).toBe(offsetPercentToBottomLine(10));
    expect(typeof layout.line === 'number' && layout.line < 0).toBe(true);
  });

  it('preserves explicit top WebVTT percentage cues instead of crushing them to the bottom', () => {
    const layout = computeCueLayout(
      { line: 8, snapToLines: false, position: 50, align: 'center' },
      10,
    );
    expect(layout.snapToLines).toBe(true);
    expect(layout.line).toBe(1);
    expect(layout.position).toBe(50);
  });

  it('preserves {\\an8} top cues at positive top snapToLines so multiple signs stack downward', () => {
    const layout = computeCueLayout(
      { line: 'auto', snapToLines: true, position: 'auto', assZone: 'top', assAlign: 'center' },
      10,
    );
    expect(layout.snapToLines).toBe(true);
    expect(layout.line).toBe(1);
    expect(layout.align).toBe('center');
  });
});

describe('scaleAssFontSizes', () => {
  const sampleAss = [
    '[Script Info]',
    'PlayResX: 1920',
    'PlayResY: 1080',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,60,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,3,1,2,10,10,40,1',
    'Style: Sign,Arial,40,&H0000FFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,2,0,8,10,10,20,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,ألا يمكنني ذلك؟!',
    'Dialogue: 0,0:00:01.00,0:00:05.00,Sign,,0,0,0,,{\\pos(400,200)\\frz15\\fs40}مرحباً \\fs99 literal',
  ].join('\n');

  it('returns input unchanged at 100%', () => {
    expect(scaleAssFontSizes(sampleAss, 100)).toBe(sampleAss);
  });

  it('scales [V4+ Styles] Fontsize and inline {\\fsN} tags while leaving literal text and rotations intact', () => {
    const scaled = scaleAssFontSizes(sampleAss, 150);
    expect(scaled).toContain('Style: Default,Arial,90,');
    expect(scaled).toContain('Style: Sign,Arial,60,');
    expect(scaled).toContain('{\\pos(400,200)\\frz15\\fs60}مرحباً \\fs99 literal');
    expect(scaled).toContain('ألا يمكنني ذلك؟!');
  });

  it('shrinks font sizes cleanly at 70%', () => {
    const scaled = scaleAssFontSizes(sampleAss, 70);
    expect(scaled).toContain('Style: Default,Arial,42,');
    expect(scaled).toContain('{\\pos(400,200)\\frz15\\fs28}');
  });
});
