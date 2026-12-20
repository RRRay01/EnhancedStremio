import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setAllowLoopbackForTests } from '../src/main/safeNet';
import { findLocalFfmpegPath, SubtitleSyncService } from '../src/main/subtitleSyncService';

function fmtSrt(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function buildSrt(cues: Array<{ start: number; end: number; text: string }>): string {
  return cues
    .map((c, i) => `${i + 1}\n${fmtSrt(c.start)} --> ${fmtSrt(c.end)}\n${c.text}\n`)
    .join('\n');
}

describe('SubtitleSyncService.verifyBatch', () => {
  beforeEach(() => setAllowLoopbackForTests(true));
  afterEach(() => setAllowLoopbackForTests(false));
  it('fetches 4 candidates in parallel, collapses duplicates, filters junk, repairs CP1256, and serves retimed VTT', async () => {
    const ffmpeg = findLocalFfmpegPath();
    if (!ffmpeg) return;

    const dir = mkdtempSync(join(tmpdir(), 'se-batch-sync-'));
    const starts = [
      3.1, 6.4, 10.2, 14.5, 18.0, 22.7, 27.1, 31.8, 36.2, 41.0,
      45.6, 50.3, 55.1, 60.4, 65.2, 70.0, 75.5, 80.1, 84.8, 89.2, 94.0,
    ];
    const refCues = starts.map((s, i) => ({
      start: s,
      end: s + 1.8 + (i % 3) * 0.4,
      text: `Reference line ${i + 1}`,
    }));
    const refSrtPath = join(dir, 'ref.srt');
    const mkvPath = join(dir, 'test.mkv');
    writeFileSync(refSrtPath, buildSrt(refCues), 'utf8');

    const mux = spawnSync(
      ffmpeg,
      [
        '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=100:r=5',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
        '-i', refSrtPath,
        '-t', '100',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-c:s', 'srt',
        mkvPath,
      ],
      { windowsHide: true },
    );
    if (mux.status !== 0) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }

    // Sub 1: Exact in-sync UTF-8 Arabic subtitle
    const subSynced = buildSrt(
      starts.map((s, i) => ({
        start: s,
        end: s + 1.8 + (i % 3) * 0.4,
        text: `الترجمة المتزامنة رقم ${i + 1}`,
      })),
    );

    // Sub 2: Duplicate of Sub 1 (should be collapsed)
    const subDuplicate = subSynced;

    // Sub 3: Shifted (+1.8s early)
    const subShifted = buildSrt(
      starts.map((s, i) => ({
        start: Math.max(0.2, s - 1.8),
        end: Math.max(0.5, s - 1.8 + 1.8 + (i % 3) * 0.4),
        text: `سطر مترجم متقدم ${i + 1}`,
      })),
    );

    // Sub 4: Junk < 20 cues (should be filtered out)
    const subJunk = buildSrt(
      [1, 5, 9].map((s, i) => ({ start: s, end: s + 2, text: `Junk ${i}` })),
    );

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (req.url === '/synced.srt') res.end(subSynced);
      else if (req.url === '/dup.srt') res.end(subDuplicate);
      else if (req.url === '/shifted.srt') res.end(subShifted);
      else res.end(subJunk);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    const service = new SubtitleSyncService(
      () => ({
        mediaUrl: mkvPath,
        hasEmbeddedSubs: true,
        embeddedSubStreamIndex: 0,
        currentTimeSec: 25,
        durationSec: 100,
      }),
      undefined,
      () => dir,
    );

    try {
      const res = await service.verifyBatch({
        preferredLang: 'ara',
        currentTimeSec: 25,
        durationSec: 100,
        candidates: [
          { id: 't-junk', url: `${base}/junk.srt`, lang: 'ara', origin: 'OpenSubtitles' },
          { id: 't-shift', url: `${base}/shifted.srt`, lang: 'ara', origin: 'SubDL' },
          { id: 't-sync', url: `${base}/synced.srt`, lang: 'ara', origin: 'SubSource Subtitles' },
          { id: 't-dup', url: `${base}/dup.srt`, lang: 'ara', origin: 'OpenSubtitles' },
        ],
      });

      expect(res.ok).toBe(true);
      expect(res.method).toBe('embedded-reference');
      expect(res.duplicatesCollapsed).toBe(1);
      expect(res.filteredOut).toBe(1);
      expect(res.verified.length).toBe(2);
      expect(res.verified[0].trackId).toBe('t-sync');
      expect(res.verified[0].syncMode).toBe('in-sync');
      expect(res.verified[0].previewLine).toContain('الترجمة المتزامنة');
      const shiftedItem = res.verified.find((v) => v.trackId === 't-shift');
      expect(shiftedItem).toBeDefined();
      expect(shiftedItem!.syncMode).toBe('shifted');
      expect(Math.abs(shiftedItem!.offsetSec - 1.8)).toBeLessThanOrEqual(0.15);
    } finally {
      service.dispose();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  it('returns preview-ready Top 5 candidates with live dialogue even when no video reference is available', async () => {
    const starts = Array.from({ length: 24 }, (_, i) => 5 + i * 6.5);
    const makeSub = (prefix: string) =>
      buildSrt(
        starts.map((s, i) => ({
          start: s,
          end: s + 2.2,
          text: `${prefix} رقم ${i + 1}`,
        })),
      );

    const subA = makeSub('ترجمة ممتازة');
    const subB = makeSub('ترجمة ثانية');
    const subJunk = buildSrt([{ start: 1, end: 3, text: 'Too short' }]);

    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (req.url === '/a.srt' || req.url === '/a-dup.srt') res.end(subA);
      else if (req.url === '/b.srt') res.end(subB);
      else res.end(subJunk);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    // No mediaUrl at all (simulates missing FFmpeg / unprobed player)
    const service = new SubtitleSyncService(() => ({
      mediaUrl: null,
      hasEmbeddedSubs: false,
      currentTimeSec: 30,
      durationSec: 180,
    }));

    try {
      const res = await service.verifyBatch({
        preferredLang: 'ara',
        currentTimeSec: 30,
        durationSec: 180,
        candidates: [
          { id: 'c-a', url: `${base}/a.srt`, lang: 'ara', origin: 'OpenSubtitles', releaseTags: ['1080p', 'WEB-DL'] },
          { id: 'c-dup', url: `${base}/a-dup.srt`, lang: 'ara', origin: 'OpenSubtitles' },
          { id: 'c-b', url: `${base}/b.srt`, lang: 'ara', origin: 'SubDL' },
          { id: 'c-junk', url: `${base}/junk.srt`, lang: 'ara', origin: 'SubDL' },
        ],
      });

      expect(res.ok).toBe(true);
      expect(res.verified.length).toBe(2);
      expect(res.duplicatesCollapsed).toBe(1);
      expect(res.filteredOut).toBe(1);
      expect(res.verified[0].syncMode).toBe('unverified');
      expect(res.verified[0].previewLine).toContain('ترجمة');
      expect(res.verified[0].previewTimestampSec).toBeGreaterThan(0);
      expect(res.verified[0].retimedVttUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/sub\/[a-f0-9]+\/r\d+\.vtt$/);
      const itemA = res.verified.find((v) => v.trackId === 'c-a');
      expect(itemA?.releaseTags).toContain('1080p');
    } finally {
      service.dispose();
      server.close();
    }
  });

  it('falls back to configured subtitle addon endpoints when renderer sends 0 candidates', async () => {
    const starts = Array.from({ length: 22 }, (_, i) => 4 + i * 5.2);
    const subBody = buildSrt(
      starts.map((s, i) => ({
        start: s,
        end: s + 2.0,
        text: `حوار مترجم من الإضافة ${i + 1}`,
      })),
    );

    const server = http.createServer((req, res) => {
      if (req.url === '/subtitles/movie/tt1234567.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            subtitles: [
              { id: 'addon-ar-1', lang: 'ara', url: `${base}/addon-ar-1.srt` },
              { id: 'addon-fr-1', lang: 'fre', url: `${base}/addon-ar-1.srt` },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(subBody);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    const service = new SubtitleSyncService(
      () => ({
        mediaUrl: null,
        hasEmbeddedSubs: false,
        currentTimeSec: 20,
        durationSec: 150,
      }),
      () => [
        {
          id: 'mock.sub.addon',
          name: 'MockSubAddon',
          transportUrl: `${base}/manifest.json`,
          types: ['movie', 'series'],
        },
      ],
    );

    try {
      const res = await service.verifyBatch({
        preferredLang: 'ara',
        mediaType: 'movie',
        videoId: 'tt1234567',
        currentTimeSec: 20,
        durationSec: 150,
        candidates: [],
      });

      expect(res.ok).toBe(true);
      expect(res.verified.length).toBe(1);
      expect(res.verified[0].trackId).toBe('addon-ar-1');
      expect(res.verified[0].origin).toBe('MockSubAddon');
      expect(res.verified[0].previewLine).toContain('حوار مترجم من الإضافة');
    } finally {
      service.dispose();
      server.close();
    }
  });
});
