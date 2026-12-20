import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalStreamProxy } from '../src/main/localStreamProxy';
import {
  formatDiagnosticReport,
  PlaybackDiagnostics,
  redactUrlForLogs,
} from '../src/main/playbackDiagnostics';
import type { DebugDiagnosticsSnapshot } from '../src/shared/types';

describe('playbackDiagnostics', () => {
  it('redacts Debrid API keys, UUIDs, query values, and basic auth while preserving host and filename', () => {
    const torboxUrl =
      'https://api.torbox.app/v1/api/torrents/requestdl?token=secret_tb_key_12345&torrent_id=98765&file_id=1';
    const redactedTorbox = redactUrlForLogs(torboxUrl);
    expect(redactedTorbox).toContain('https://api.torbox.app/v1/api/torrents/requestdl');
    expect(redactedTorbox).not.toContain('secret_tb_key_12345');
    expect(redactedTorbox).toContain('token=<redacted>');
    expect(redactedTorbox).toContain('torrent_id=<redacted>');

    const torrentioUrl =
      'https://torrentio.strem.fun/providers=yts|realdebrid=MYSECRETAPIKEY1234567890/resolve/realdebrid/abcdef0123456789abcdef0123456789abcdef01/0/Dune.Part.Two.2024.2160p.REMUX.mkv';
    const redactedTorrentio = redactUrlForLogs(torrentioUrl);
    expect(redactedTorrentio).not.toContain('MYSECRETAPIKEY1234567890');
    expect(redactedTorrentio).not.toContain('abcdef0123456789abcdef0123456789abcdef01');
    expect(redactedTorrentio).toContain('Dune.Part.Two.2024.2160p.REMUX.mkv');
    expect(redactedTorrentio).toContain('https://torrentio.strem.fun/');

    const uuidUrl =
      'https://user:pass@cdn.example.com/dl/550e8400-e29b-41d4-a716-446655440000/Movie.2024.mp4';
    const redactedUuid = redactUrlForLogs(uuidUrl);
    expect(redactedUuid).not.toContain('user:pass');
    expect(redactedUuid).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(redactedUuid).toContain('<redacted>@cdn.example.com');
    expect(redactedUuid).toContain('Movie.2024.mp4');
  });

  it('records redacted entries, caps ring buffer at 1000, writes log file, and clears cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'se-diag-test-'));
    try {
      const diag = new PlaybackDiagnostics(dir);
      expect(diag.getLogFilePath()?.endsWith('playback-debug.log')).toBe(true);

      diag.setBypassLocalProxy(true);
      expect(diag.isBypassLocalProxy()).toBe(true);
      diag.setVerboseMpvLogs(true);
      expect(diag.isVerboseMpvLogs()).toBe(true);

      diag.log(
        'mpv',
        'error',
        'Failed to open https://cdn.torbox.app/a1b2c3d4e5f6a1b2c3d4e5f6/Video.mkv?sig=TOPSECRET',
        'code=-13',
      );

      const entries = diag.getEntries();
      expect(entries.length).toBe(3);
      const errEntry = entries[2];
      expect(errEntry.source).toBe('mpv');
      expect(errEntry.level).toBe('error');
      expect(errEntry.message).not.toContain('TOPSECRET');
      expect(errEntry.message).toContain('Video.mkv');

      const fileContent = readFileSync(diag.getLogFilePath()!, 'utf8');
      expect(fileContent).toContain('[MPV][ERROR]');
      expect(fileContent).not.toContain('TOPSECRET');

      for (let i = 0; i < 1020; i++) {
        diag.log('proxy', 'debug', `event ${i}`);
      }
      expect(diag.getEntries().length).toBe(1000);
      expect(diag.getEntries()[999].message).toBe('event 1019');

      diag.clear();
      expect(diag.getEntries().length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks structured per-load timing traces and formats a waterfall breakdown safely', () => {
    const diag = new PlaybackDiagnostics();
    diag.markPlayerRouteEntered(Date.now() - 350);
    diag.startLoadTrace({
      loadId: 1,
      label: 'Jujutsu Kaisen S01E18.mkv',
      mode: 'direct-proxy',
      prewarmHit: false,
      startOffsetSec: 120,
    });
    diag.updateLoadTrace({
      cdnHost: 'nexus.erth.tb-cdn.earth',
      fileSizeBytes: 583 * 1024 * 1024,
    });
    diag.recordLoadPhase('proxy-redirect (1 hop)', 1420, 'torrentio.strem.fun -> nexus.erth.tb-cdn.earth');
    diag.recordLoadPhase('proxy-cdn-ttfb', 380, 'nexus.erth.tb-cdn.earth');
    diag.recordLoadPhase('mpv-file-loaded', 2650, 'mkv / hevc / aac / hwdec=d3d11va');
    diag.updateLoadTrace({ status: 'ready', fileLoadedMs: 2650, firstFrameMs: 3120, totalMs: 3120 });

    const traces = diag.getLoadTimings();
    expect(traces.length).toBe(1);
    expect(traces[0].routeToLoadfileMs).toBeGreaterThanOrEqual(300);
    expect(traces[0].phases.length).toBe(3);

    const report = formatDiagnosticReport({
      generatedAt: Date.now(),
      appVersion: '1.7.46',
      electronVersion: '36.9.5',
      platform: 'win32',
      arch: 'x64',
      useLibmpv: true,
      hardwareDecoding: true,
      bypassLocalProxy: false,
      verboseMpvLogs: false,
      proxyPort: 54321,
      logFilePath: null,
      mpvStatus: { available: true, enabled: true, initialized: true },
      mpvProps: {},
      serverStatus: null,
      loadTimings: traces,
      entries: [],
    });

    expect(report).toContain('=== Load Performance Breakdown (Last 1 Loads) ===');
    expect(report).toContain('#1 Jujutsu Kaisen S01E18.mkv [direct-proxy, cold');
    expect(report).toContain('fileLoaded=2650ms | firstFrame=3120ms');
    expect(report).toContain('route->loadfile:');
    expect(report).toContain('proxy-redirect (1 hop): 1420ms');
    expect(report).toContain('proxy-cdn-ttfb: 380ms');
  });

  it('formats a readable, secret-safe diagnostic report', () => {
    const baseTs = 1_700_000_000_000;
    const snap: DebugDiagnosticsSnapshot = {
      generatedAt: baseTs + 2500,
      appVersion: '1.6.3',
      electronVersion: '35.0.0',
      platform: 'win32',
      arch: 'x64',
      useLibmpv: true,
      hardwareDecoding: true,
      bypassLocalProxy: false,
      verboseMpvLogs: true,
      proxyPort: 54321,
      logFilePath: 'C:\\Users\\test\\playback-debug.log',
      mpvStatus: {
        available: true,
        enabled: true,
        initialized: true,
        mpvVersion: '0.41.0',
        ffmpegVersion: '7.1',
        hwdec: 'd3d11va',
        streamMode: 'direct-proxy',
        lastLoadMs: 320,
      },
      mpvProps: {
        'vo-configured': 'yes',
        'hwdec-current': 'd3d11va',
        path: 'http://127.0.0.1:54321/s/0123456789abcdef0123456789abcdef0123456789abcdef/s1',
      },
      serverStatus: {
        online: true,
        url: 'http://127.0.0.1:11470',
        checkedAt: baseTs + 2000,
        managedByApp: true,
        transcodeProfile: null,
        keyframeSeekFixActive: true,
      },
      entries: [
        {
          id: 1,
          ts: baseTs,
          source: 'shell',
          level: 'info',
          message: 'mpv-command loadfile #1',
        },
        {
          id: 2,
          ts: baseTs + 1250,
          source: 'mpv',
          level: 'error',
          message: '[ffmpeg] Server returned 403 Forbidden',
          details: 'reason=error err=-13',
        },
      ],
    };

    const report = formatDiagnosticReport(snap);
    expect(report).toContain('=== Stremio Enhanced Playback Debug Report ===');
    expect(report).toContain('App: v1.6.3');
    expect(report).toContain('LocalProxy: port=54321');
    expect(report).toContain('libmpv: available=true initialized=true version=0.41.0');
    expect(report).toContain('StreamingServer: online=true');
    expect(report).toContain('+   0.000s [SHELL:INFO] mpv-command loadfile #1');
    expect(report).toContain(
      '+   1.250s [MPV:ERROR] [ffmpeg] Server returned 403 Forbidden | reason=error err=-13',
    );
    expect(report).not.toContain('0123456789abcdef0123456789abcdef0123456789abcdef');
  });

  it('exposes /health endpoint and diagnostic logging on LocalStreamProxy', async () => {
    const logs: string[] = [];
    const proxy = new LocalStreamProxy({
      allowLocalhostForTest: true,
      onDiagnosticLog: (_level, message) => logs.push(message),
    });
    try {
      const port = await proxy.start();
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { ok: boolean; port: number };
      expect(data.ok).toBe(true);
      expect(data.port).toBe(port);
      expect(logs.some((m) => m.includes(`127.0.0.1:${port}`))).toBe(true);
    } finally {
      proxy.dispose();
    }
  });
});
