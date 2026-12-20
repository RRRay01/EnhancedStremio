import { describe, expect, it, vi } from 'vitest';
import {
  evaluateEndFileDecision,
  getDefaultMpvStartupOptions,
  MpvController,
  pickBestReferenceEmbeddedSubIndex,
  shouldResetSubDelayOnSidChange,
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
    expect(map.get('demuxer-mkv-subtitle-preroll')).toBe('yes');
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

  it('resets sub-delay when switching to an embedded subtitle track, while preserving manual delay on the same track', () => {
    const trackList = [
      { id: 1, type: 'video' },
      { id: 1, type: 'audio', lang: 'eng' },
      { id: 1, type: 'sub', lang: 'ara', external: false },
      { id: 2, type: 'sub', lang: 'eng', external: false },
      { id: 3, type: 'sub', lang: 'ara', external: true },
    ];

    // Switching from external sub #3 -> embedded sub #1 MUST reset stale sub-delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: 3,
        nextSidRaw: '1',
        trackList,
        retimedSubTrackId: 3,
        hasExternalSubLoadedInMpv: true,
      }),
    ).toBe(true);

    // Switching from no subtitle -> embedded sub #2 MUST reset stale sub-delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: false,
        nextSidRaw: '2',
        trackList,
        retimedSubTrackId: null,
        hasExternalSubLoadedInMpv: false,
      }),
    ).toBe(true);

    // Redundant re-selection of the exact same embedded track #1 preserves manual delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: 1,
        nextSidRaw: '1',
        trackList,
        retimedSubTrackId: null,
        hasExternalSubLoadedInMpv: false,
      }),
    ).toBe(false);

    // Selecting external retimed track #3 does NOT reset delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: 1,
        nextSidRaw: '3',
        trackList,
        retimedSubTrackId: 3,
        hasExternalSubLoadedInMpv: true,
      }),
    ).toBe(false);

    // Turning subtitles off ('no') does not trigger embedded reset
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: 1,
        nextSidRaw: 'no',
        trackList,
        retimedSubTrackId: null,
        hasExternalSubLoadedInMpv: false,
      }),
    ).toBe(false);

    // Selecting 'auto' when embedded tracks exist resets stale delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: null,
        nextSidRaw: 'auto',
        trackList,
        retimedSubTrackId: null,
        hasExternalSubLoadedInMpv: false,
      }),
    ).toBe(true);

    // Early startup before track-list arrives: numeric sid with no external sub in mpv resets delay
    expect(
      shouldResetSubDelayOnSidChange({
        prevSid: null,
        nextSidRaw: '1',
        trackList: null,
        retimedSubTrackId: null,
        hasExternalSubLoadedInMpv: false,
      }),
    ).toBe(true);
  });

  it('pickBestReferenceEmbeddedSubIndex skips bitmap codecs and deprioritizes Forced/Signs tracks', () => {
    // 0: PGS bitmap, 1: Forced Signs & Songs ASS, 2: Full English dialogue SRT -> picks 2
    expect(
      pickBestReferenceEmbeddedSubIndex([
        { codec: 'hdmv_pgs_subtitle', lang: 'eng', title: 'English PGS' },
        { codec: 'ass', lang: 'eng', title: 'Signs & Songs (Forced)', forced: true },
        { codec: 'subrip', lang: 'eng', title: 'English Full' },
      ]),
    ).toBe(2);

    // Falls back to forced text track only when no full dialogue track exists
    expect(
      pickBestReferenceEmbeddedSubIndex([
        { codec: 'dvd_subtitle', lang: 'eng' },
        { codec: 'ass', lang: 'eng', title: 'Forced', forced: true },
      ]),
    ).toBe(1);

    // Returns -1 when only bitmap subtitles exist
    expect(
      pickBestReferenceEmbeddedSubIndex([
        { codec: 'hdmv_pgs_subtitle', lang: 'eng' },
        { codec: 'vobsub', lang: 'ara' },
      ]),
    ).toBe(-1);
  });

  it('uses mpv_observe_property + mpv_command_async without calling blocking synchronous libmpv APIs', () => {
    const shellMessages: string[] = [];
    const ctrl = new MpvController(
      {
        sendShellMessage: (msg) => shellMessages.push(msg),
        onPlaybackStateChanged: () => {},
        onWindowVisibilityRequest: () => {},
        onInterfaceScaleRequest: () => {},
        onQuitRequest: () => {},
      },
      true,
      true,
    );

    const syncGet = vi.fn(() => {
      throw new Error('synchronous mpv_get_property_string must NOT be called');
    });
    const syncSet = vi.fn(() => {
      throw new Error('synchronous mpv_set_property_string must NOT be called');
    });
    const syncCmd = vi.fn(() => {
      throw new Error('synchronous mpv_command must NOT be called');
    });
    const asyncCmd = vi.fn(() => 0);
    const observeProp = vi.fn(() => 0);

    const queuedEvents: Array<{
      event_id: number;
      error: number;
      data: unknown;
    }> = [
      {
        event_id: 22, // MPV_EVENT_PROPERTY_CHANGE
        error: 0,
        data: { name: 'duration', format: 1, data: { value: '1336.46' } },
      },
      {
        event_id: 22,
        error: 0,
        data: { name: 'video-params', format: 1, data: { value: '{"w":1920,"h":1080}' } },
      },
      {
        event_id: 22,
        error: 0,
        data: { name: 'hwdec-current', format: 1, data: { value: 'd3d11va' } },
      },
      {
        event_id: 22,
        error: 0,
        data: { name: 'time-pos', format: 1, data: { value: '42.5' } },
      },
    ];

    const fakeBindings = {
      koffi: {
        decode: (ptr: unknown) => ptr,
      },
      mpv_create: () => ({}),
      mpv_initialize: () => 0,
      mpv_set_option_string: () => 0,
      mpv_set_property_string: syncSet,
      mpv_get_property_string: syncGet,
      mpv_observe_property: observeProp,
      mpv_command: syncCmd,
      mpv_command_async: asyncCmd,
      mpv_request_log_messages: () => 0,
      mpv_wait_event: () => queuedEvents.shift() ?? { event_id: 0, error: 0, data: null },
      mpv_terminate_destroy: () => {},
      eventStruct: {},
      startFileStruct: {},
      endFileStruct: {},
      logMessageStruct: {},
      propertyStruct: {},
      strPtrStruct: {},
    };

    const internal = ctrl as unknown as {
      ctx: unknown;
      bindings: unknown;
      hasActiveFile: boolean;
      drainEvents: () => void;
      pollObservedProperties: (force: boolean) => void;
    };
    internal.ctx = { fake: true };
    internal.bindings = fakeBindings;
    internal.hasActiveFile = true;

    internal.drainEvents();
    internal.pollObservedProperties(true);

    expect(syncGet).not.toHaveBeenCalled();
    expect(syncSet).not.toHaveBeenCalled();
    expect(syncCmd).not.toHaveBeenCalled();
    expect(observeProp).toHaveBeenCalled();

    // Verify async property updates populated status and emitted video-ready
    expect(ctrl.getStatus().hwdec).toBe('d3d11va');
    expect(ctrl.getPlaybackState().currentTime).toBe(42.5);
    expect(ctrl.getPlaybackState().duration).toBe(1336.46);
    expect(shellMessages.some((m) => m.includes('mpv-event-video-ready'))).toBe(true);

    // Verify runtime setters and retimed sub-add dispatch via mpv_command_async only
    ctrl.setPaused(false);
    ctrl.setSpeed(1.25);
    ctrl.setSubDelay(-0.5);
    ctrl.loadRetimedSubtitle('http://127.0.0.1:54321/sub/tok/1', 'Synced', 54321);

    expect(syncGet).not.toHaveBeenCalled();
    expect(syncSet).not.toHaveBeenCalled();
    expect(syncCmd).not.toHaveBeenCalled();
    expect(asyncCmd).toHaveBeenCalledWith(expect.anything(), 0, ['set', 'pause', 'no', null]);
    expect(asyncCmd).toHaveBeenCalledWith(expect.anything(), 0, ['set', 'speed', '1.250', null]);
    expect(asyncCmd).toHaveBeenCalledWith(expect.anything(), 0, ['set', 'sub-delay', '-0.500', null]);
    expect(asyncCmd).toHaveBeenCalledWith(expect.anything(), 0, [
      'sub-add',
      'http://127.0.0.1:54321/sub/tok/1',
      'select',
      'Synced',
      'ara',
      null,
    ]);

    ctrl.dispose();
  });
});
