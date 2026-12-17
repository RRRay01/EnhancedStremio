import type { DebugDiagnosticsSnapshot } from './types';

/**
 * Redacts API keys, Debrid tokens, query string values, and long opaque path tokens
 * from URLs while preserving protocol, hostname, port, path structure, and filename/extension
 * so debug reports are safe to share publicly.
 */
export function redactUrlForLogs(input: string): string {
  if (!input) return '';
  return input.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
    try {
      const u = new URL(rawUrl);
      const segments = u.pathname.split('/').map((seg, idx, arr) => {
        if (!seg) return seg;
        const isLast = idx === arr.length - 1;
        // Preserve obvious media filenames on the last segment (unless it's a pure hex/token)
        if (isLast && /\.[a-z0-9]{2,5}$/i.test(seg) && !/^[a-f0-9]{24,}\./i.test(seg)) {
          return seg.length > 80 ? `${seg.slice(0, 60)}...${seg.slice(-16)}` : seg;
        }
        // Mask anything that looks like an API key, token, UUID, JWT, base64, or long hash
        if (
          /^[0-9a-f]{16,}$/i.test(seg) ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) ||
          seg.length >= 24 ||
          seg.includes('=')
        ) {
          return `<redacted:${seg.length}>`;
        }
        return seg;
      });

      let queryPart = '';
      if (u.search) {
        const keys = Array.from(u.searchParams.keys());
        queryPart = keys.length > 0 ? `?${keys.map((k) => `${k}=<redacted>`).join('&')}` : '?<redacted>';
      }

      const authPart = u.username || u.password ? '<redacted>@' : '';
      return `${u.protocol}//${authPart}${u.host}${segments.join('/')}${queryPart}`;
    } catch {
      return rawUrl.length > 64 ? `${rawUrl.slice(0, 32)}...<redacted>` : rawUrl;
    }
  });
}

export function formatDiagnosticReport(snapshot: DebugDiagnosticsSnapshot): string {
  const lines: string[] = [];
  lines.push('=== Stremio Enhanced Playback Debug Report ===');
  lines.push(`Generated: ${new Date(snapshot.generatedAt).toISOString()}`);
  lines.push(
    `App: v${snapshot.appVersion} | Electron: ${snapshot.electronVersion} | Platform: ${snapshot.platform}/${snapshot.arch}`,
  );
  lines.push(
    `Flags: useLibmpv=${snapshot.useLibmpv} | hwdec=${snapshot.hardwareDecoding} | bypassLocalProxy=${snapshot.bypassLocalProxy} | verboseMpvLogs=${snapshot.verboseMpvLogs}`,
  );
  lines.push(
    `LocalProxy: port=${snapshot.proxyPort || 'offline'} | ShellWindow: ${snapshot.mpvStatus.initialized ? 'active' : 'fallback-html5'}`,
  );

  const m = snapshot.mpvStatus;
  lines.push(
    `libmpv: available=${m.available} initialized=${m.initialized} version=${m.mpvVersion ?? 'n/a'} ffmpeg=${m.ffmpegVersion ?? 'n/a'} hwdec=${m.hwdec ?? 'n/a'} mode=${m.streamMode ?? 'none'} lastLoadMs=${m.lastLoadMs ?? 'n/a'}`,
  );
  if (m.dllPath) lines.push(`libmpv DLL: ${m.dllPath}`);
  if (m.error) lines.push(`libmpv Init/Last Error: ${m.error}`);

  if (snapshot.mpvProps && Object.keys(snapshot.mpvProps).length > 0) {
    const propPairs = Object.entries(snapshot.mpvProps)
      .map(([k, v]) => `${k}=${v === null ? 'null' : redactUrlForLogs(v)}`)
      .join(' | ');
    lines.push(`libmpv Live Props: ${propPairs}`);
  }

  const s = snapshot.serverStatus;
  if (s) {
    lines.push(
      `StreamingServer: online=${s.online} url=${s.url} managed=${Boolean(s.managedByApp)} profile=${s.transcodeProfile ?? 'default'} seekFix=${Boolean(s.keyframeSeekFixActive)}${s.error ? ` error=${s.error}` : ''}`,
    );
  }

  lines.push('');
  lines.push(`--- Recent Events (${snapshot.entries.length}) ---`);
  const baseTs = snapshot.entries[0]?.ts ?? snapshot.generatedAt;
  for (const e of snapshot.entries) {
    const deltaMs = Math.max(0, e.ts - baseTs);
    const secs = (deltaMs / 1000).toFixed(3).padStart(8, ' ');
    const tag = `[${e.source.toUpperCase()}:${e.level.toUpperCase()}]`;
    lines.push(`+${secs}s ${tag} ${e.message}${e.details ? ` | ${e.details}` : ''}`);
  }
  return lines.join('\n');
}
