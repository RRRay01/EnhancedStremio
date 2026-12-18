import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSafeExtensionFilename } from '../src/main/extensionManager';
import { parseMatroskaSubtitleTracks } from '../src/main/fastMediaProber';
import {
  isAllowedShellMpvProperty,
  isAllowedShellObserveProperty,
  validateLocalFileInDir,
  validateShellMpvCommand,
} from '../src/main/mpvController';
import { isPrivateOrReservedIp, validateOutboundHttpUrl } from '../src/main/safeNet';
import { sanitizeDownloadDirectory } from '../src/main/settingsStore';
import { mergeLateProbeCandidates, type ProbePlanTask } from '../src/main/streamPickerService';
import { validateFfmpegMediaInput } from '../src/main/subtitleSyncService';
import { WatchPartyService } from '../src/main/watchPartyService';
import { redactUrlForLogs } from '../src/shared/debugFormat';
import { rankStreams } from '../src/shared/streamScorer';
import { getSubtitlePreset } from '../src/shared/subtitlePresets';
import { extractSubtitleMetadataTags } from '../src/shared/subtitleRanker';
import { parseSubtitleCues } from '../src/shared/subtitleRetimer';
import { snapToStandardFpsRatio } from '../src/shared/subtitleSyncAlgorithm';
import type { RankedStream, WatchPartyRemoteAction } from '../src/shared/types';
import { encryptPartyMessage } from '../src/shared/watchPartyCrypto';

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

describe('Audit regression tests (B4, B5, B7, B10, B12, O9)', () => {
  it('B4: snapToStandardFpsRatio never falsely snaps zero drift (1.0) to 23.976/24', () => {
    expect(snapToStandardFpsRatio(1.0)).toBeNull();
    expect(snapToStandardFpsRatio(1.0002)).toBeNull();
    expect(snapToStandardFpsRatio(0.9998)).toBeNull();

    const filmToNtsc = snapToStandardFpsRatio(23.976 / 24);
    expect(filmToNtsc).not.toBeNull();
    expect(filmToNtsc?.ratio).toBeCloseTo(23.976 / 24, 5);

    const ntscToPal = snapToStandardFpsRatio(25 / 23.976);
    expect(ntscToPal).not.toBeNull();
    expect(ntscToPal?.ratio).toBeCloseTo(25 / 23.976, 5);
  });

  it('B5: parseMatroskaSubtitleTracks handles valid 0-byte EBML elements without halting', () => {
    // Minimal EBML + Segment + Tracks + TrackEntry containing:
    // - TrackNumber (0xD7) = 1
    // - TrackType (0x83) = 17 (subtitle)
    // - FlagDefault (0x88) with 0-byte VINT size (0x80)
    // - CodecID (0x86) = "S_TEXT/UTF8"
    // - Language (0x22 0xB5 0x9C) = "ara"
    const vint = (len: number) => Buffer.from([0x80 | len]);
    const el = (id: number[], body: Buffer) => Buffer.concat([Buffer.from(id), vint(body.length), body]);

    const trackEntryBody = Buffer.concat([
      el([0xd7], Buffer.from([1])),
      el([0x83], Buffer.from([17])),
      el([0x88], Buffer.alloc(0)), // 0-byte element!
      el([0x86], Buffer.from('S_TEXT/UTF8', 'ascii')),
      el([0x22, 0xb5, 0x9c], Buffer.from('ara', 'ascii')),
    ]);
    const tracks = el([0x16, 0x54, 0xae, 0x6b], el([0xae], trackEntryBody));
    const ebmlHeader = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from('matroska', 'ascii')));
    const segment = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), tracks]);
    const mkvBuf = Buffer.concat([ebmlHeader, segment]);

    const parsed = parseMatroskaSubtitleTracks(mkvBuf);
    expect(parsed.tracksComplete).toBe(true);
    expect(parsed.tracks.length).toBe(1);
    expect(parsed.tracks[0].language).toBe('ara');
    expect(parsed.tracks[0].codec).toBe('subrip');
  });

  it('B7: blocks expanded IPv6 SSRF bypasses, trailing-dot localhost, unsafe download dirs, NTFS ADS, and unsafe mpv commands', () => {
    // IPv6 edge cases
    expect(isPrivateOrReservedIp('0:0:0:0:0:ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedIp('0:0:0:0:0:ffff:c0a8:101')).toBe(true);
    expect(isPrivateOrReservedIp('64:ff9b::127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('2002:7f00:0001::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1zzz')).toBe(true);
    expect(validateOutboundHttpUrl('http://localhost.:8080/secret')).toBeNull();
    expect(validateOutboundHttpUrl('http://localhost.:11470/test')).toBeNull();

    // Download directory sanitization
    expect(sanitizeDownloadDirectory('C:\\', '')).toBe('');
    expect(sanitizeDownloadDirectory('/', '')).toBe('');
    expect(sanitizeDownloadDirectory('\\\\fileserver\\share', '')).toBe('');
    expect(sanitizeDownloadDirectory('./relative-dir', '')).toBe('');

    // ExtensionManager NTFS ADS rejection
    expect(() => assertSafeExtensionFilename('theme', 'evil:ads.theme.css')).toThrow();
    expect(assertSafeExtensionFilename('theme', 'clean-dark.theme.css')).toBe('clean-dark.theme.css');

    // mpv command & observe allowlists
    expect(validateShellMpvCommand(['loadfile', 'http://192.168.1.5/a.mkv', 'replace']).ok).toBe(false);
    expect(
      validateShellMpvCommand(['loadfile', 'https://cdn.example.com/a.mkv', 'replace', 'tls-verify=no']).ok,
    ).toBe(false);
    expect(
      validateShellMpvCommand(['loadfile', 'https://cdn.example.com/a.mkv\r\nX-Injected: 1', 'replace']).ok,
    ).toBe(false);
    expect(isAllowedShellObserveProperty('input-ipc-server')).toBe(false);
    expect(isAllowedShellObserveProperty('sid')).toBe(true);
    expect(isAllowedShellObserveProperty('path')).toBe(true);
  });

  it('B10: enforces host-only control against guest policy toggles and pre-hello playback spoofing', () => {
    const actions: WatchPartyRemoteAction[] = [];
    const svc = new WatchPartyService({
      onStateChanged: () => {},
      onRemoteAction: (a) => actions.push(a),
    });

    const internals = svc as unknown as {
      roomCode: string;
      status: string;
      isHost: boolean;
      hostOnlyControl: boolean;
      handleEncryptedEnvelope: (env: string) => void;
    };
    internals.roomCode = 'K7M-4NP';
    internals.status = 'connected';
    internals.isHost = false;
    internals.hostOnlyControl = true;

    // Guest attempts to disable hostOnlyControl via policy message -> must be ignored
    const guestPolicyEnv = encryptPartyMessage('K7M-4NP', {
      kind: 'policy',
      clientId: 'guest-evil',
      nickname: 'Evil Guest',
      hostOnlyControl: false,
      sentAt: Date.now(),
    });
    internals.handleEncryptedEnvelope(guestPolicyEnv);
    expect(internals.hostOnlyControl).toBe(true);

    // Unknown/pre-hello sender attempts playback control -> must be ignored
    const spoofedPlaybackEnv = encryptPartyMessage('K7M-4NP', {
      kind: 'playback',
      playback: {
        imdbId: 'tt0944947',
        type: 'series',
        videoId: 'tt0944947:1:1',
        timeSec: 500,
        paused: true,
        playbackRate: 1,
        sentAt: Date.now(),
        senderId: 'guest-evil',
        senderName: 'Evil Guest',
      },
    });
    internals.handleEncryptedEnvelope(spoofedPlaybackEnv);
    expect(actions.length).toBe(0);

    svc.dispose();
  });

  it('B12 & O9: fixes stream scorer, subtitle ranker .cc domain, retimer long cues/SRT numbers, and preset prototype safety', () => {
    // Standalone ⬇️ on P2P torrent must not be flagged as uncached debrid; 480p DTS-HD must parse as SD (not 720p)
    const [p2pStream] = rankStreams(
      [
        {
          url: 'https://example.com/stream.mkv',
          name: 'Torrentio',
          addonName: 'Torrentio',
          description: 'Show S01E01 480p DTS-HD WEB-DL ⬇️ 2.1 GB 👤 150',
        },
      ],
      { preferredSubLang: 'ar', preferCachedDebrid: true, usingLibmpv: true },
    );
    expect(p2pStream.isUncachedDebrid).toBe(false);
    expect(p2pStream.resolution).toBe('SD');

    // .cc domain URL must not trigger HI (Closed Captions) tag
    const tags = extractSubtitleMetadataTags({
      id: 'sub-1',
      kind: 'external',
      lang: 'ara',
      url: 'https://subdl.cc/download/12345.srt',
      label: 'Arabic',
    });
    expect(tags).not.toContain('HI');

    // Long cues (>20s) preserved, and SRT sequence numbers without blank lines stripped cleanly
    const srt = [
      '1',
      '00:00:01,000 --> 00:00:46,000',
      'Long narrator intro line',
      '2',
      '00:00:47,000 --> 00:00:50,000',
      'Second line without blank separator',
    ].join('\n');
    const cues = parseSubtitleCues(srt);
    expect(cues.length).toBe(2);
    expect(cues[0].endSec - cues[0].startSec).toBeCloseTo(45, 2);
    expect(cues[0].text).toBe('Long narrator intro line');
    expect(cues[1].text).toBe('Second line without blank separator');

    // Prototype keys must safely fall back to default preset
    const preset = getSubtitlePreset('__proto__');
    expect(preset.id).toBe('arabic_cinema');
    expect(getSubtitlePreset('constructor').id).toBe('arabic_cinema');
  });
});
