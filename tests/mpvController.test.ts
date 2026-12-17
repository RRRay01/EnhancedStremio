import { describe, expect, it } from 'vitest';
import {
  evaluateEndFileDecision,
  getDefaultMpvStartupOptions,
} from '../src/main/mpvController';

describe('MpvController startup options & playback lifecycle', () => {
  it('excludes aggressive FFmpeg/lavf options that break HTTP range seeking and 4K HDR playback', () => {
    const opts = getDefaultMpvStartupOptions({
      wid: '123456',
      hardwareDecoding: true,
      preferredSubLang: 'ara',
      fontsDir: 'C:\\fonts',
    });
    const map = new Map(opts);

    // Essential safe options remain active
    expect(map.get('wid')).toBe('123456');
    expect(map.get('vo')).toBe('gpu-next,gpu');
    expect(map.get('hwdec')).toBe('d3d11va');
    expect(map.get('hr-seek')).toBe('no');
    expect(map.get('hr-seek-framedrop')).toBe('yes');
    expect(map.get('cache')).toBe('yes');
    expect(map.get('sub-fonts-dir')).toBe('C:\\fonts');

    // Regression guard: none of the v1.6.0 playback-breaking flags may be present
    expect(map.has('stream-lavf-o')).toBe(false);
    expect(map.has('demuxer-lavf-o')).toBe(false);
    expect(map.has('demuxer-lavf-probesize')).toBe(false);
    expect(map.has('demuxer-lavf-analyzeduration')).toBe(false);
    expect(map.has('vd-lavc-fast')).toBe(false);
    expect(map.has('cache-pause-initial')).toBe(false);
    expect(map.has('cache-pause-wait')).toBe(false);

    const serialized = opts.map(([k, v]) => `${k}=${v}`).join('\n');
    expect(serialized).not.toContain('multiple_requests');
    expect(serialized).not.toContain('fastseek');
  });

  it('ignores redirect events, stale playlist entries, and redundant post-stop events', () => {
    expect(
      evaluateEndFileDecision({
        reason: 'redirect',
        eventPlaylistEntryId: 1,
        activePlaylistEntryId: 1,
        hasActiveFile: true,
        videoReadyEmitted: false,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: true,
      }),
    ).toBe('ignore');

    // Stale end-file from previous playlist entry #1 after entry #2 started
    expect(
      evaluateEndFileDecision({
        reason: 'stop',
        eventPlaylistEntryId: 1,
        activePlaylistEntryId: 2,
        hasActiveFile: true,
        videoReadyEmitted: false,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: true,
      }),
    ).toBe('ignore');

    // Redundant stop after explicit stop command already cleared hasActiveFile
    expect(
      evaluateEndFileDecision({
        reason: 'stop',
        eventPlaylistEntryId: 2,
        activePlaylistEntryId: null,
        hasActiveFile: false,
        videoReadyEmitted: false,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: false,
      }),
    ).toBe('ignore');
  });

  it('retries direct raw URL once on proxy error or 0-second early EOF, then emits ended on second failure', () => {
    // Proxy error -> retry raw URL directly
    expect(
      evaluateEndFileDecision({
        reason: 'error',
        eventPlaylistEntryId: 3,
        activePlaylistEntryId: 3,
        hasActiveFile: true,
        videoReadyEmitted: false,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: true,
      }),
    ).toBe('retry-direct');

    // Early 0-second EOF via proxy before first frame decoded -> retry raw URL directly
    expect(
      evaluateEndFileDecision({
        reason: 'eof',
        eventPlaylistEntryId: 3,
        activePlaylistEntryId: 3,
        hasActiveFile: true,
        videoReadyEmitted: false,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: true,
      }),
    ).toBe('retry-direct');

    // Normal EOF after playback actually started -> emit ended (do NOT restart movie!)
    expect(
      evaluateEndFileDecision({
        reason: 'eof',
        eventPlaylistEntryId: 3,
        activePlaylistEntryId: 3,
        hasActiveFile: true,
        videoReadyEmitted: true,
        streamMode: 'direct-proxy',
        retriedDirectFallback: false,
        hasRawFallback: true,
      }),
    ).toBe('emit-ended');

    // Second error after already retrying direct fallback -> emit ended
    expect(
      evaluateEndFileDecision({
        reason: 'error',
        eventPlaylistEntryId: 4,
        activePlaylistEntryId: 4,
        hasActiveFile: true,
        videoReadyEmitted: false,
        streamMode: 'direct',
        retriedDirectFallback: true,
        hasRawFallback: true,
      }),
    ).toBe('emit-ended');
  });
});
