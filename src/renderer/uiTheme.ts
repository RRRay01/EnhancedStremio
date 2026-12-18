/**
 * Unified Cinema Control design system shared across all Shadow DOM overlays and panels.
 *
 * Design principles:
 * - Deep carbon-obsidian neutral surfaces (60% canvas / 30% structural / 10% warm amber accent)
 * - Crisp hairline borders, single-elevation depth (no nested cards inside cards)
 * - Unboxed inline metadata with typographic separators (·) instead of pill badge clutter
 * - Strictly tabular numerals for timestamps, percentages, transfer rates, and room codes
 * - WCAG AA contrast, visible focus-visible outlines, and prefers-reduced-motion compliance
 * - Coordinated overlay slots via root CSS custom properties so overlays never collide
 */

export const SE_DESIGN_TOKENS = {
  bgCanvas: '#0b0d12',
  bgSurface: '#12161f',
  bgElevated: '#181d29',
  bgHover: 'rgba(255, 255, 255, 0.06)',
  border: 'rgba(255, 255, 255, 0.09)',
  borderStrong: 'rgba(255, 255, 255, 0.16)',
  text: '#f3f5f8',
  textSecondary: '#cbd5e1',
  textMuted: '#94a3b8',
  textSubtle: '#64748b',
  accent: '#f59e0b',
  accentHover: '#fbbf24',
  accentSoft: 'rgba(245, 158, 11, 0.14)',
  accentBorder: 'rgba(245, 158, 11, 0.36)',
  accentInk: '#111318',
  ok: '#22c55e',
  okText: '#86efac',
  warn: '#f59e0b',
  warnText: '#fcd34d',
  err: '#ef4444',
  errText: '#fca5a5',
  info: '#38bdf8',
  infoText: '#7dd3fc',
  radiusSm: '6px',
  radiusMd: '10px',
  radiusLg: '14px',
  shadowLg: '0 20px 52px rgba(0, 0, 0, 0.68)',
  shadowMd: '0 12px 32px rgba(0, 0, 0, 0.54)',
  easeOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
} as const;

export const UI_BASE_CSS = `
  :host {
    all: initial;
    --se-bg-canvas: var(--se-stremio-bg, ${SE_DESIGN_TOKENS.bgCanvas});
    --se-bg-surface: var(--se-stremio-surface, rgba(255, 255, 255, 0.055));
    --se-bg-elevated: var(--se-stremio-control, rgba(255, 255, 255, 0.09));
    --se-bg-hover: var(--se-stremio-hover, rgba(255, 255, 255, 0.13));
    --se-border: var(--se-stremio-border, rgba(255, 255, 255, 0.07));
    --se-border-strong: rgba(255, 255, 255, 0.14);
    --se-text: #ffffff;
    --se-text-secondary: rgba(255, 255, 255, 0.82);
    --se-text-muted: rgba(255, 255, 255, 0.56);
    --se-text-subtle: rgba(255, 255, 255, 0.42);
    --se-accent: var(--se-stremio-accent, #f3c969);
    --se-accent-hover: var(--se-stremio-accent-hover, #f7d584);
    --se-accent-soft: var(--se-stremio-accent-soft, rgba(243, 201, 105, 0.16));
    --se-accent-border: rgba(255, 255, 255, 0.18);
    --se-accent-ink: var(--se-stremio-accent-ink, #141414);
    --se-toggle-on: var(--se-stremio-toggle-on, #e0434e);
    --se-toggle-knob: var(--se-stremio-toggle-knob, #ffffff);
    --se-ok: ${SE_DESIGN_TOKENS.ok};
    --se-ok-text: ${SE_DESIGN_TOKENS.okText};
    --se-warn: ${SE_DESIGN_TOKENS.warn};
    --se-warn-text: ${SE_DESIGN_TOKENS.warnText};
    --se-err: ${SE_DESIGN_TOKENS.err};
    --se-err-text: ${SE_DESIGN_TOKENS.errText};
    --se-info: ${SE_DESIGN_TOKENS.info};
    --se-info-text: ${SE_DESIGN_TOKENS.infoText};
    --se-radius-sm: 10px;
    --se-radius-md: 12px;
    --se-radius-lg: 16px;
    --se-radius-pill: 9999px;
    --se-shadow-lg: ${SE_DESIGN_TOKENS.shadowLg};
    --se-shadow-md: ${SE_DESIGN_TOKENS.shadowMd};
    --se-ease: ${SE_DESIGN_TOKENS.easeOut};
    --se-font-display: var(--se-stremio-font, 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif);
    --se-font-sans: var(--se-stremio-font, 'Plus Jakarta Sans', 'DM Sans', system-ui, -apple-system, sans-serif);
    --se-font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Consolas, monospace;
    font-family: var(--se-font-sans);
    color: var(--se-text);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  *, *::before, *::after {
    box-sizing: border-box;
  }
  button, input, select, textarea {
    font-family: inherit;
  }
  button:focus-visible,
  input:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  a:focus-visible {
    outline: 2px solid var(--se-accent);
    outline-offset: 2px;
  }
  .se-tabular {
    font-variant-numeric: tabular-nums;
    font-feature-settings: "tnum" 1;
  }
  .se-mono {
    font-family: var(--se-font-mono);
    font-variant-numeric: tabular-nums;
  }
  .se-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.2;
    white-space: nowrap;
  }
  .se-status.ok { color: var(--se-ok-text); }
  .se-status.warn { color: var(--se-warn-text); }
  .se-status.err { color: var(--se-err-text); }
  .se-status.info { color: var(--se-info-text); }
  .se-status.muted { color: var(--se-text-muted); }

  ::-webkit-scrollbar {
    width: 6px;
    height: 6px;
  }
  ::-webkit-scrollbar-track {
    background: transparent;
  }
  ::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.14);
    border-radius: 3px;
  }
  ::-webkit-scrollbar-thumb:hover {
    background: rgba(255, 255, 255, 0.24);
  }

  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0.01ms !important;
      scroll-behavior: auto !important;
    }
  }
`;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Coordinates fixed overlay positions across decoupled Shadow DOM hosts
 * so overlays never stack on top of each other.
 */
export function setOverlaySlotVar(name: string, value: string): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.style.setProperty(name, value);
}

/**
 * Ensures Plus Jakarta Sans, DM Sans, and JetBrains Mono are loaded once in the document
 * so Shadow DOM overlays inherit crisp studio typography.
 */
export function ensureStudioFontsLoaded(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById('se-studio-fonts-link')) return;
  const link = document.createElement('link');
  link.id = 'se-studio-fonts-link';
  link.rel = 'stylesheet';
  link.href =
    'https://fonts.googleapis.com/css2?family=DM+Sans:ital,opsz,wght@0,9..40,400..700;1,9..40,400..600&family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap';
  document.head?.appendChild(link);
}

export const SE_ICONS = {
  sliders:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="2" y1="14" x2="6" y2="14"/><line x1="10" y1="8" x2="14" y2="8"/><line x1="18" y1="16" x2="22" y2="16"/></svg>',
  close:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  skipForward:
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5.5 5.2v13.6L14.8 12 5.5 5.2zm10.5 0h2.5v13.6H16V5.2z"/></svg>',
  play:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.5 4.8v14.4L19 12 6.5 4.8z"/></svg>',
  download:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  sparkles:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  chevronLeft:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
  chevronRight:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
  check:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  refresh:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  users:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  message:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  subtitles:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 15h4m4 0h2M7 11h2m4 0h4"/></svg>',
  copy:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  folder:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  trash:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  pause:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  film:
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="2.2"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/></svg>',
  tv:
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>',
  home:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
  puzzle:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.402 2.402 0 0 1 12 1.998c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02z"/></svg>',
  terminal:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  zap:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  search:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
} as const;
