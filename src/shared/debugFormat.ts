import type { DebugDiagnosticsSnapshot } from './types';

const CREDENTIAL_PARENT_SEGMENTS = new Set([
  'token',
  'apikey',
  'api_key',
  'key',
  'secret',
  'auth',
  'download',
  'dl',
]);

/**
 * Redacts API keys, Debrid tokens, query string values, and long opaque path tokens
 * from URLs while preserving protocol, hostname, port, path structure, and filename/extension
 * so debug reports are safe to share publicly.
 */
export function redactUrlForLogs(input: string): string {
  if (!input) return '';
  return input.replace(/https?:\/\/[^\s"<>)\]]+/gi, (matched) => {
    // Strip trailing single quote/comma/semicolon if URL was quoted in prose, while preserving internal apostrophes (e.g. They're)
    let trailing = '';
    let rawUrl = matched;
    while (rawUrl.length > 0 && /[';,]$/.test(rawUrl)) {
      trailing = rawUrl.slice(-1) + trailing;
      rawUrl = rawUrl.slice(0, -1);
    }
    try {
      const u = new URL(rawUrl);
      const rawSegments = u.pathname.split('/');
      const segments = rawSegments.map((seg, idx, arr) => {
        if (!seg) return seg;
        const isLast = idx === arr.length - 1;
        const prev = idx > 0 ? arr[idx - 1].toLowerCase() : '';
        const prev2 = idx > 1 ? arr[idx - 2].toLowerCase() : '';
        // Preserve obvious media filenames on the last segment (unless it's a pure hex/token)
        if (isLast && /\.[a-z0-9]{2,5}$/i.test(seg) && !/^[a-f0-9]{24,}\./i.test(seg)) {
          return seg.length > 80 ? `${seg.slice(0, 60)}...${seg.slice(-16)}` : seg;
        }
        // Redact known debrid/addon credential path positions even if shorter than 24 chars:
        // e.g. /resolve/<provider>/<token>/..., /token/<val>, /key/<val>, /download/<token>/...
        const isCredentialPosition =
          (!isLast && (prev2 === 'resolve' || CREDENTIAL_PARENT_SEGMENTS.has(prev))) ||
          (isLast && CREDENTIAL_PARENT_SEGMENTS.has(prev) && !/\.[a-z0-9]{2,5}$/i.test(seg));
        if (
          isCredentialPosition ||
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
      return `${u.protocol}//${authPart}${u.host}${segments.join('/')}${queryPart}${trailing}`;
    } catch {
      return (rawUrl.length > 64 ? `${rawUrl.slice(0, 32)}...<redacted>` : rawUrl) + trailing;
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

  if (snapshot.loadTimings && snapshot.loadTimings.length > 0) {
    lines.push('');
    lines.push(`=== Load Performance Breakdown (Last ${snapshot.loadTimings.length} Loads) ===`);
    for (const trace of snapshot.loadTimings) {
      const warmTag =
        trace.prewarmHit === true ? 'warm' : trace.prewarmHit === false ? 'cold' : 'unknown';
      const sizePart =
        trace.fileSizeBytes && trace.fileSizeBytes > 0
          ? ` | ${(trace.fileSizeBytes / (1024 * 1024)).toFixed(1)} MiB`
          : '';
      const hostPart = trace.cdnHost ? ` | cdn=${trace.cdnHost}` : '';
      const startPart =
        trace.startOffsetSec && trace.startOffsetSec > 0 ? ` | start=+${Math.round(trace.startOffsetSec)}s` : '';
      const timingPart =
        trace.status === 'ready'
          ? `fileLoaded=${trace.fileLoadedMs ?? trace.totalMs ?? 0}ms${trace.firstFrameMs !== undefined ? ` | firstFrame=${trace.firstFrameMs}ms` : ''}`
          : `${trace.status}${trace.totalMs !== undefined ? ` (${trace.totalMs}ms)` : ''}${trace.error ? ` err=${trace.error}` : ''}`;
      lines.push(
        `#${trace.loadId} ${redactUrlForLogs(trace.label)} [${trace.mode}, ${warmTag}${sizePart}${hostPart}${startPart}] -> ${timingPart}`,
      );
      if (trace.routeToLoadfileMs !== undefined) {
        lines.push(`   ├─ route->loadfile: ${trace.routeToLoadfileMs}ms (Stremio Web UI prep before mpv)`);
      }
      const denom = Math.max(1, trace.firstFrameMs ?? trace.fileLoadedMs ?? trace.totalMs ?? 0);
      trace.phases.forEach((p, idx) => {
        const branch = idx === trace.phases.length - 1 ? '└─' : '├─';
        const pct = Math.min(100, Math.round((p.durationMs / denom) * 100));
        const off = p.offsetMs !== undefined ? ` @+${p.offsetMs}ms` : '';
        const detail = p.detail ? ` (${redactUrlForLogs(p.detail)})` : '';
        lines.push(`   ${branch} ${p.name}: ${p.durationMs}ms (${pct}%${off})${detail}`);
      });
    }
  }

  if (snapshot.logsDir) {
    lines.push(`Logs Dir: ${snapshot.logsDir}`);
  }
  if (snapshot.crashDumpsDir) {
    lines.push(`Crash Dumps Dir: ${snapshot.crashDumpsDir}`);
  }
  if (snapshot.previousSession) {
    lines.push(
      `Previous Session: crashed=${snapshot.previousSession.crashed} archivedLog=${snapshot.previousSession.logFilePath ?? 'none'}`,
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

  if (snapshot.previousSession?.crashed && snapshot.previousSession.tail) {
    lines.push('');
    lines.push('=== Previous Session Crash Log (Tail) ===');
    lines.push(snapshot.previousSession.tail);
  }

  return lines.join('\n');
}
