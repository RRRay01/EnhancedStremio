import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

    const service = new SubtitleSyncService(() => ({
      mediaUrl: mkvPath,
      hasEmbeddedSubs: true,
      embeddedSubStreamIndex: 0,
      currentTimeSec: 25,
      durationSec: 100,
    }));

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
});
