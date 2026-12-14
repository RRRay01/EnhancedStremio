export type CueVerticalZone = 'top' | 'middle' | 'bottom';
export type CueAlign = 'start' | 'center' | 'end' | 'left' | 'right';

export interface OriginalCueMetadata {
  line: number | 'auto';
  snapToLines: boolean;
  position: number | 'auto';
  align?: CueAlign;
  assZone?: CueVerticalZone;
  assAlign?: CueAlign;
  assLinePercent?: number;
  assPosPercent?: number;
}

export interface ParsedAssTagResult {
  cleanedText: string;
  zone?: CueVerticalZone;
  align?: CueAlign;
  linePercent?: number;
  posPercent?: number;
}

/**
 * Parses common ASS alignment/position override tags (e.g. `{\an8}`, `{\pos(640,120)}`)
 * that sometimes survive SRT/VTT conversion, returning cleaned display text and layout hints.
 */
export function parseAssPositionTag(text: string): ParsedAssTagResult {
  let zone: CueVerticalZone | undefined;
  let align: CueAlign | undefined;
  let linePercent: number | undefined;
  let posPercent: number | undefined;

  // Match numpad alignment {\an1}..{\an9} (can appear inside combined tag blocks like {\an8\b1})
  const anMatch = text.match(/\{[^}]*\\an([1-9])[^}]*\}/i);
  if (anMatch) {
    const num = Number.parseInt(anMatch[1], 10);
    if (num >= 7) zone = 'top';
    else if (num >= 4) zone = 'middle';
    else zone = 'bottom';

    const col = ((num - 1) % 3); // 0=left, 1=center, 2=right
    if (col === 0) align = 'left';
    else if (col === 1) align = 'center';
    else align = 'right';
  }

  // Match {\pos(x,y)} assuming common 1920x1080 or 1280x720 or 384x288 playRes heuristics
  const posMatch = text.match(/\{[^}]*\\pos\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)[^}]*\}/i);
  if (posMatch) {
    const x = Number.parseFloat(posMatch[1]);
    const y = Number.parseFloat(posMatch[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const [refW, refH] =
        x > 1280 || y > 720 ? [1920, 1080] : x > 640 || y > 360 ? [1280, 720] : [384, 288];
      posPercent = Math.max(5, Math.min(95, Math.round((x / refW) * 100)));
      linePercent = Math.max(4, Math.min(94, Math.round((y / refH) * 100)));
      if (!zone) {
        if (linePercent <= 35) zone = 'top';
        else if (linePercent <= 65) zone = 'middle';
        else zone = 'bottom';
      }
    }
  }

  // Strip only positioning/override blocks that start with `{\` so normal dialogue brackets remain untouched
  const cleanedText = text.replace(/\{\\[^}]*\}/g, '').trim();
  return {
    cleanedText: cleanedText.length > 0 ? cleanedText : text,
    zone,
    align,
    linePercent,
    posPercent,
  };
}

export interface ComputedCueLayout {
  snapToLines: boolean;
  line: number | 'auto';
  position?: number | 'auto';
  align?: CueAlign;
}

/**
 * Converts Stremio's bottom offset percentage (0..100) into a snap-to-lines
 * negative integer line so Chromium's native WebVTT collision avoidance runs
 * and prevents simultaneous cues from ever overlapping.
 */
export function offsetPercentToBottomLine(offsetPercent: number): number {
  const clamped = Math.max(0, Math.min(80, Number.isFinite(offsetPercent) ? offsetPercent : 0));
  // 0% -> -1 (bottom edge), 5% -> -2 (above seekbar), 10% -> -3, etc.
  return -1 - Math.round(clamped / 5);
}

/**
 * Determines the non-overlapping WebVTT layout for a cue, preserving original
 * top/middle/custom screen positions instead of letting Stremio crush them to the bottom.
 */
export function computeCueLayout(
  meta: OriginalCueMetadata,
  stremioOffsetPercent: number,
): ComputedCueLayout {
  // 1. Explicit ASS tag hints (e.g. {\an8} top signs or {\pos(x,y)})
  if (meta.assZone === 'top') {
    return {
      snapToLines: true,
      line: 1, // Positive snapToLines stacks multiple top signs cleanly downward!
      position: meta.assPosPercent ?? (meta.assAlign === 'left' ? 15 : meta.assAlign === 'right' ? 85 : 'auto'),
      align: meta.assAlign,
    };
  }

  if (meta.assZone === 'middle') {
    return {
      snapToLines: true,
      line: 6,
      position: meta.assPosPercent ?? (meta.assAlign === 'left' ? 15 : meta.assAlign === 'right' ? 85 : 'auto'),
      align: meta.assAlign,
    };
  }

  // 2. Original WebVTT cue already specified an explicit top/middle vertical position
  if (meta.line !== 'auto' && typeof meta.line === 'number' && Number.isFinite(meta.line)) {
    if (!meta.snapToLines) {
      // Percentage-based VTT line (0..100): preserve top/middle placement using snapToLines so simultaneous signs stack cleanly
      if (meta.line <= 35) {
        return {
          snapToLines: true,
          line: Math.max(0, Math.round(meta.line / 6)),
          position: meta.position,
          align: meta.align,
        };
      }
      if (meta.line <= 65) {
        return {
          snapToLines: true,
          line: Math.max(4, Math.round(meta.line / 6)),
          position: meta.position,
          align: meta.align,
        };
      }
    } else if (meta.line >= 0 && meta.line <= 10) {
      // Explicit top/mid integer line in WebVTT (0 = very top, 1 = second line, etc.)
      return {
        snapToLines: true,
        line: meta.line,
        position: meta.position,
        align: meta.align,
      };
    }
  }

  // 3. Standard bottom dialogue cue -> use snapToLines=true with negative integer line
  // so Chromium's W3C WebVTT overlap avoidance stacks simultaneous cues cleanly upward!
  return {
    snapToLines: true,
    line: offsetPercentToBottomLine(stremioOffsetPercent),
    position:
      meta.assPosPercent ??
      (meta.position !== 'auto' ? meta.position : meta.assAlign === 'left' ? 15 : meta.assAlign === 'right' ? 85 : undefined),
    align: meta.assAlign ?? meta.align,
  };
}

function formatScaledNum(value: number, minVal: number): string {
  const clamped = Math.max(minVal, value);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Scales font sizes inside an ASS/SSA subtitle document cleanly:
 * - Multiplies `[V4+ Styles]` / `[V4 Styles]` `Fontsize` by `scalePercent / 100`
 * - Proportionally adjusts `Outline` and `Shadow` thickness
 * - Scales inline `{\fsN}` override tags inside `[Events]` Dialogue lines
 * Preserves all coordinates (`\pos`, `\move`), rotations (`\frz`), alignments, colors, and RTL text.
 */
export function scaleAssFontSizes(assContent: string, scalePercent: number): string {
  if (!assContent || !Number.isFinite(scalePercent)) return assContent;
  const clampedPct = Math.max(50, Math.min(250, Math.round(scalePercent)));
  if (clampedPct === 100) return assContent;

  const factor = clampedPct / 100;
  const borderFactor = Math.pow(factor, 0.7);

  const lineBreak = assContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = assContent.split(/\r?\n/);

  let section = '';
  let fontsizeIdx = -1;
  let outlineIdx = -1;
  let shadowIdx = -1;
  let styleFieldCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.toLowerCase();
      continue;
    }

    if (section === '[v4+ styles]' || section === '[v4 styles]') {
      if (/^format\s*:/i.test(trimmed)) {
        const fields = trimmed
          .slice(trimmed.indexOf(':') + 1)
          .split(',')
          .map((f) => f.trim().toLowerCase());
        styleFieldCount = fields.length;
        fontsizeIdx = fields.indexOf('fontsize');
        outlineIdx = fields.indexOf('outline');
        shadowIdx = fields.indexOf('shadow');
        continue;
      }

      if (/^style\s*:/i.test(trimmed) && fontsizeIdx >= 0) {
        const colonPos = line.indexOf(':');
        const prefix = line.slice(0, colonPos + 1);
        const rest = line.slice(colonPos + 1);
        const leadingSpace = rest.match(/^\s*/)?.[0] ?? '';
        const parts = rest.trimStart().split(',');

        if (parts.length >= styleFieldCount && parts.length > fontsizeIdx) {
          const fs = Number.parseFloat(parts[fontsizeIdx]);
          if (Number.isFinite(fs) && fs > 0) {
            parts[fontsizeIdx] = formatScaledNum(fs * factor, 8);
          }
          if (outlineIdx >= 0 && outlineIdx < parts.length) {
            const ol = Number.parseFloat(parts[outlineIdx]);
            if (Number.isFinite(ol) && ol > 0) {
              parts[outlineIdx] = formatScaledNum(ol * borderFactor, 0.5);
            }
          }
          if (shadowIdx >= 0 && shadowIdx < parts.length) {
            const sh = Number.parseFloat(parts[shadowIdx]);
            if (Number.isFinite(sh) && sh > 0) {
              parts[shadowIdx] = formatScaledNum(sh * borderFactor, 0);
            }
          }
          lines[i] = `${prefix}${leadingSpace}${parts.join(',')}`;
        }
      }
      continue;
    }

    if (section === '[events]' && /^dialogue\s*:/i.test(trimmed) && line.includes('\\fs')) {
      // Scale `\fs<num>` only inside `{...}` ASS override tag blocks (never plain dialogue text)
      lines[i] = line.replace(/\{[^}]*\}/g, (block) =>
        block.replace(/\\fs(\d+(?:\.\d+)?)/g, (_m, numStr: string) => {
          const n = Number.parseFloat(numStr);
          if (!Number.isFinite(n) || n <= 0) return `\\fs${numStr}`;
          return `\\fs${formatScaledNum(n * factor, 8)}`;
        }),
      );
    }
  }

  return lines.join(lineBreak);
}
