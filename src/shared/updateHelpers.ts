export interface ReleaseNoteEntry {
  note?: string | null;
}

export function sanitizeReleaseNotes(
  raw: string | ReleaseNoteEntry[] | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => (typeof entry?.note === 'string' ? entry.note : ''))
      .filter(Boolean)
      .join('\n');
  }

  const stripped = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!stripped) return undefined;
  return stripped.length > 260 ? `${stripped.slice(0, 257).trimEnd()}...` : stripped;
}
