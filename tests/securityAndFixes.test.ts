import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isAllowedShellMpvProperty,
  validateLocalFileInDir,
  validateShellMpvCommand,
} from '../src/main/mpvController';
import { isPrivateOrReservedIp, validateOutboundHttpUrl } from '../src/main/safeNet';
import { mergeLateProbeCandidates, type ProbePlanTask } from '../src/main/streamPickerService';
import { validateFfmpegMediaInput } from '../src/main/subtitleSyncService';
import { redactUrlForLogs } from '../src/shared/debugFormat';
import { rankStreams } from '../src/shared/streamScorer';
import type { RankedStream } from '../src/shared/types';

function makeRankedStream(overrides: {
  id: string;
  url: string;
  score: number;
  subHintTier: 'explicit' | 'likely' | 'none';
}): RankedStream {
  const [base] = rankStreams(
    [{ url: overrides.url, name: 'Addon', title: 'Show S01E01 1080p WEB-DL' }],
    { preferredSubLang: 'ar', preferCachedDebrid: true, usingLibmpv: true },
  );
  return {
    ...base,
    id: overrides.id,
    score: overrides.score,
    isHealthy: true,
    isCachedDebrid: true,
    isUncachedDebrid: false,
    subHintTier: overrides.subHintTier,
  };
}

describe('mpv shell command & property allowlists (#1)', () => {
  it('blocks dangerous libmpv commands and allows safe playback commands', () => {
    expect(validateShellMpvCommand(['run', 'calc.exe']).ok).toBe(false);
    expect(validateShellMpvCommand(['subprocess', 'cmd.exe']).ok).toBe(false);
    expect(validateShellMpvCommand(['load-script', '/tmp/pwn.lua']).ok).toBe(false);
    expect(validateShellMpvCommand(['screenshot-to-file', 'C:\\pwn.png']).ok).toBe(false);
    expect(validateShellMpvCommand(['cycle', 'log-file']).ok).toBe(false);

    // Unsafe loadfile schemes & per-file options
    expect(validateShellMpvCommand(['loadfile', 'file:///C:/Windows/win.ini']).ok).toBe(false);
    expect(validateShellMpvCommand(['loadfile', '-foo']).ok).toBe(false);
    expect(
      validateShellMpvCommand(['loadfile', 'https://cdn.example.com/v.mkv', 'replace', 'script=pwn.lua']).ok,
    ).toBe(false);
    expect(
      validateShellMpvCommand(['loadfile', 'https://cdn.example.com/v.mkv', 'replace', 'log-file=C:\\x.log']).ok,
    ).toBe(false);
    expect(validateShellMpvCommand(['sub-add', 'file:///etc/passwd']).ok).toBe(false);

    // Safe commands
    expect(validateShellMpvCommand(['loadfile', 'https://cdn.example.com/v.mkv', 'replace']).ok).toBe(true);
    expect(
      validateShellMpvCommand(['loadfile', 'https://cdn.example.com/v.mkv', 'replace', 'start=12.5,pause=no']).ok,
    ).toBe(true);
    expect(validateShellMpvCommand(['sub-add', 'https://subs.example.com/ar.vtt', 'select']).ok).toBe(true);
    expect(validateShellMpvCommand(['seek', '10', 'relative']).ok).toBe(true);
    expect(validateShellMpvCommand(['stop']).ok).toBe(true);
    expect(validateShellMpvCommand(['cycle', 'pause']).ok).toBe(true);
  });

  it('blocks dangerous libmpv properties and allows safe playback properties', () => {
    expect(isAllowedShellMpvProperty('log-file')).toBe(false);
    expect(isAllowedShellMpvProperty('stream-record')).toBe(false);
    expect(isAllowedShellMpvProperty('script')).toBe(false);
    expect(isAllowedShellMpvProperty('input-ipc-server')).toBe(false);
    expect(isAllowedShellMpvProperty('vo')).toBe(false);
    expect(isAllowedShellMpvProperty('glsl-shaders')).toBe(false);

    expect(isAllowedShellMpvProperty('pause')).toBe(true);
    expect(isAllowedShellMpvProperty('volume')).toBe(true);
    expect(isAllowedShellMpvProperty('sid')).toBe(true);
    expect(isAllowedShellMpvProperty('sub-delay')).toBe(true);
    expect(isAllowedShellMpvProperty('time-pos')).toBe(true);
  });
});

describe('SSRF & outbound URL validation (#2, #9)', () => {
  it('detects private, loopback, link-local, and reserved IP addresses', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.10.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('0.0.0.0')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);

    expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);
  });

  it('blocks non-HTTP schemes and private hosts unless pinned local streaming server is opted in', () => {
    expect(validateOutboundHttpUrl('magnet:?xt=urn:btih:1234')).toBeNull();
    expect(validateOutboundHttpUrl('file:///C:/Windows/win.ini')).toBeNull();
    expect(validateOutboundHttpUrl('ftp://example.com/a.mkv')).toBeNull();
    expect(validateOutboundHttpUrl('http://127.0.0.1:11470/hlsv2/probe')).toBeNull();
    expect(validateOutboundHttpUrl('http://localhost:8080/admin')).toBeNull();
    expect(validateOutboundHttpUrl('http://192.168.1.1/status')).toBeNull();
    expect(validateOutboundHttpUrl('http://169.254.169.254/latest/meta-data/')).toBeNull();

    expect(
      validateOutboundHttpUrl('http://127.0.0.1:11470/hlsv2/probe', { allowLocalStreamingServer: true }),
    ).not.toBeNull();
    expect(
      validateOutboundHttpUrl('http://127.0.0.1:9999/other', { allowLocalStreamingServer: true }),
    ).toBeNull();
    expect(validateOutboundHttpUrl('https://torrentio.strem.fun/manifest.json')).not.toBeNull();
  });
});

describe('Local file containment & FFmpeg input validation (#3)', () => {
  it('enforces directory containment and allowed extensions for local playback and ffmpeg', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'se-sec-test-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'se-sec-outside-'));
    try {
      const validMkv = join(baseDir, 'episode.mkv');
      const invalidTxt = join(baseDir, 'notes.txt');
      const outsideMkv = join(outsideDir, 'secret.mkv');
      writeFileSync(validMkv, 'dummy');
      writeFileSync(invalidTxt, 'dummy');
      writeFileSync(outsideMkv, 'dummy');

      const mediaExts = new Set(['.mkv', '.mp4']);
      expect(validateLocalFileInDir(validMkv, baseDir, mediaExts)).not.toBeNull();
      expect(validateLocalFileInDir(invalidTxt, baseDir, mediaExts)).toBeNull();
      expect(validateLocalFileInDir(outsideMkv, baseDir, mediaExts)).toBeNull();
      expect(validateLocalFileInDir(join(baseDir, '..', 'secret.mkv'), baseDir, mediaExts)).toBeNull();

      // FFmpeg input checks
      expect(validateFfmpegMediaInput('-f lavfi', baseDir).ok).toBe(false);
      expect(validateFfmpegMediaInput('concat:/etc/passwd', baseDir).ok).toBe(false);
      expect(validateFfmpegMediaInput('file:///C:/Windows/win.ini', baseDir).ok).toBe(false);
      expect(validateFfmpegMediaInput(outsideMkv, baseDir).ok).toBe(false);

      const okLocal = validateFfmpegMediaInput(validMkv, baseDir);
      expect(okLocal.ok).toBe(true);
      if (okLocal.ok) expect(okLocal.isLocalFile).toBe(true);

      const okHttp = validateFfmpegMediaInput('https://cdn.example.com/video.mkv', baseDir);
      expect(okHttp.ok).toBe(true);
      if (okHttp.ok) expect(okHttp.isLocalFile).toBe(false);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('URL redaction in diagnostic logs (#4)', () => {
  it('does not truncate redaction at apostrophes and redacts short credential path segments', () => {
    const withApostrophe =
      "target=https://cdn.example.com/resolve/torbox/shortKey12/They're%20Going%20to%20Party.mkv?token=supersecret&apikey=abc";
    const redacted = redactUrlForLogs(withApostrophe);
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('shortKey12');
    expect(redacted).toContain('token=<redacted>');
    expect(redacted).toContain('apikey=<redacted>');
    expect(redacted).toContain("They're%20Going%20to%20Party.mkv");
  });
});

describe('Late-arriving Tier-1 stream displacement (#7)', () => {
  it('displaces lower-tier unvisited candidates when a slower addon returns Tier-1 explicit streams', () => {
    const low1 = makeRankedStream({
      id: 'low-1',
      url: 'https://cdn.example.com/low1.mkv',
      score: 120,
      subHintTier: 'none',
    });
    const low2 = makeRankedStream({
      id: 'low-2',
      url: 'https://cdn.example.com/low2.mkv',
      score: 110,
      subHintTier: 'likely',
    });
    const low3 = makeRankedStream({
      id: 'low-3',
      url: 'https://cdn.example.com/low3.mkv',
      score: 100,
      subHintTier: 'none',
    });

    const probeQueue: ProbePlanTask[] = [];
    const opts = {
      effectiveCap: 3,
      stopAfterVerifiedCount: 1,
      autoProbeTopStreams: true,
      probeTop: false,
      probeCachedTorBox: false,
      alreadyProbedIds: new Map(),
    };

    // Fast addon fills queue to effectiveCap = 3
    mergeLateProbeCandidates(probeQueue, 0, [low1, low2, low3], opts);
    expect(probeQueue.length).toBe(3);
    expect(probeQueue[0].item.id).toBe('low-2'); // likely ahead of none

    // Cursor advances past item 0 (already dispatched); items 1 and 2 are unvisited
    const lateTier1 = makeRankedStream({
      id: 'tier1-ar',
      url: 'https://cdn.example.com/ar.mkv',
      score: 90,
      subHintTier: 'explicit',
    });
    mergeLateProbeCandidates(probeQueue, 1, [low1, low2, low3, lateTier1], opts);

    expect(probeQueue.length).toBe(3);
    expect(probeQueue[0].item.id).toBe('low-2'); // visited item preserved
    expect(probeQueue[1].item.id).toBe('tier1-ar'); // Tier-1 jumped ahead of unvisited low-tier items!
    expect(probeQueue.map((t) => t.item.id)).not.toContain('low-3'); // lowest-priority unvisited displaced
  });
});
