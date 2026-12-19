/**
 * Shared helpers for parsing, formatting, and matching Skip Overlay hotkeys
 * (both keyboard keys and mouse buttons, with primary + optional secondary slots).
 */

const MOUSE_BINDING_RE = /^mouse(\d+)$/i;

export function formatMouseButtonBinding(button: number): string {
  if (!Number.isInteger(button) || button < 0 || button > 15) return '';
  return `Mouse${button}`;
}

export function parseMouseButtonBinding(binding: string | null | undefined): number | null {
  if (!binding) return null;
  const match = binding.trim().match(MOUSE_BINDING_RE);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num >= 0 && num <= 15 ? num : null;
}

export function isMouseButtonBinding(binding: string | null | undefined): boolean {
  return parseMouseButtonBinding(binding) !== null;
}

export function sanitizeSkipHotkey(
  value: unknown,
  fallback: string,
  allowEmpty = false,
): string {
  if (typeof value !== 'string') return fallback;
  // Preserve single space key (' ') if user bound Spacebar
  if (value === ' ') return ' ';
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return allowEmpty ? '' : fallback;
  }
  const mouseBtn = parseMouseButtonBinding(trimmed);
  if (mouseBtn !== null) {
    return `Mouse${mouseBtn}`;
  }
  return trimmed.slice(0, 32);
}

/**
 * Human-friendly label for Settings UI buttons.
 */
export function formatSkipHotkeyLabel(binding: string | null | undefined): string {
  if (!binding) return 'Unbound';
  if (binding === ' ') return 'Space';
  const mouseBtn = parseMouseButtonBinding(binding);
  if (mouseBtn !== null) {
    switch (mouseBtn) {
      case 0:
        return 'Left Click';
      case 1:
        return 'Middle Click';
      case 2:
        return 'Right Click';
      case 3:
        return 'Mouse 4 (Back)';
      case 4:
        return 'Mouse 5 (Forward)';
      default:
        return `Mouse ${mouseBtn + 1}`;
    }
  }
  return binding.length === 1 ? binding.toUpperCase() : binding;
}

/**
 * Compact badge label shown inside the Skip button during playback.
 */
export function formatSkipHotkeyBadgePart(binding: string | null | undefined): string {
  if (!binding) return '';
  if (binding === ' ') return 'Space';
  const mouseBtn = parseMouseButtonBinding(binding);
  if (mouseBtn !== null) {
    switch (mouseBtn) {
      case 0:
        return 'LMB';
      case 1:
        return 'MMB';
      case 2:
        return 'RMB';
      case 3:
        return 'M4';
      case 4:
        return 'M5';
      default:
        return `M${mouseBtn + 1}`;
    }
  }
  return binding.length === 1 ? binding.toUpperCase() : binding;
}

export function formatSkipHotkeyBadge(
  primary: string | null | undefined,
  secondary?: string | null | undefined,
): string {
  const p = formatSkipHotkeyBadgePart(primary);
  const s = formatSkipHotkeyBadgePart(secondary);
  if (p && s && p.toLowerCase() !== s.toLowerCase()) {
    return `${p} / ${s}`;
  }
  return p || s || '';
}

export function matchesSkipKeyBinding(
  binding: string | null | undefined,
  eventKey: string,
): boolean {
  if (!binding || !eventKey) return false;
  if (isMouseButtonBinding(binding)) return false;
  if (binding === ' ' || binding.toLowerCase() === 'space') {
    return eventKey === ' ' || eventKey.toLowerCase() === 'spacebar';
  }
  return eventKey.toLowerCase() === binding.toLowerCase();
}

export function matchesSkipMouseBinding(
  binding: string | null | undefined,
  eventButton: number,
): boolean {
  const expected = parseMouseButtonBinding(binding);
  return expected !== null && expected === eventButton;
}
