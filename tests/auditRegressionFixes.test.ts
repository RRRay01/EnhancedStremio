import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DownloadService } from '../src/main/downloadService';
import { LocalStreamProxy } from '../src/main/localStreamProxy';
import { evaluateEndFileDecision, validateShellMpvCommand } from '../src/main/mpvController';
import { setAllowLoopbackForTests } from '../src/main/safeNet';
import { SettingsStore } from '../src/main/settingsStore';
import { WatchPartyService } from '../src/main/watchPartyService';
import {
  buildOfflineLibraryViewModel,
  extractOfflineSeriesTitle,
  formatEpisodeTag,
  isSeriesDownloadItem,
} from '../src/shared/offlineGrouping';
import { buildRetimedVtt } from '../src/shared/subtitleRetimer';
import type { DownloadItem, SubtitleCueItem } from '../src/shared/types';
import { encryptPartyMessage } from '../src/shared/watchPartyCrypto';

function makeDeterministicPayload(sizeBytes: number): Buffer {
  const buf = Buffer.alloc(sizeBytes);
  for (let i = 0; i < sizeBytes; i++) {
    buf[i] = (i * 31 + (i >> 8) * 17) & 0xff;
  }
  return buf;
}

describe('Audit regression tests (red -> green)', () => {
  beforeEach(() => {
    setAllowLoopbackForTests(true);
  });

  afterEach(() => {
    setAllowLoopbackForTests(false);
  });

  describe('MpvController loadfile option parser differential', () => {
    it('blocks single-quote, escaped-quote, mid-value-quote, and %len% smuggling', () => {
      const payloads = [
        `force-media-title='x,script=C:/evil.lua,pause='no`,
        `force-media-title="x\\",log-file=C:/pwn.txt,pause="no`,
        `start=0"x,script=C:/evil.lua,pause="no`,
        `force-media-title=%3%abc,script=C:/evil.lua`,
      ];
      for (const opt of payloads) {
        const res = validateShellMpvCommand([
          'loadfile',
          'https://cdn.example.com/movie.mkv',
          'replace',
          opt,
        ]);
        expect(res.ok, `Expected blocked for option: ${opt}`).toBe(false);
      }
    });

    it('still allows valid allowlisted loadfile options including double-quoted title', () => {
      const res = validateShellMpvCommand([
        'loadfile',
        'https://cdn.example.com/movie.mkv',
        'replace',
        'start=12.5,pause=no,force-media-title="My Movie, Part 1"',
      ]);
      expect(res.ok).toBe(true);
    });
  });

  describe('MpvController stale END_FILE before START_FILE', () => {
    it('ignores END_FILE(stop) from a superseded file while awaitingStartFile is true', () => {
      const decision = evaluateEndFileDecision({
        reason: 'stop',
        eventPlaylistEntryId: 1,
        activePlaylistEntryId: null,
        hasActiveFile: true,
        awaitingStartFile: true,
        videoReadyEmitted: false,
        streamMode: undefined,
        retriedDirectFallback: false,
        hasRawFallback: false,
      });
      expect(decision).toBe('ignore');
    });
  });

  describe('LocalStreamProxy duplicate retry & active-reader preemption', () => {
    it('does not corrupt cached block bytes when attempt 0 drops mid-block (single retry only)', async () => {
      // 3 MiB payload (6 x 512 KiB blocks); target block 1 (512 KiB..1 MiB) so it uses startBlockFetch
      const payload = makeDeterministicPayload(3 * 1024 * 1024);
      const BLOCK = 512 * 1024;
      let block1Requests = 0;

      const server = http.createServer((req, res) => {
        const range = req.headers.range;
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Length': String(payload.byteLength),
            'Accept-Ranges': 'bytes',
          });
          res.end();
          return;
        }
        const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), payload.byteLength - 1) : payload.byteLength - 1;
        const slice = payload.subarray(start, end + 1);

        if (start === BLOCK && end === 2 * BLOCK - 1) {
          block1Requests++;
          if (block1Requests === 1) {
            // Send 64 KB then abruptly reset socket to trigger aborted+close
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
              'Content-Length': String(slice.byteLength),
              'Accept-Ranges': 'bytes',
            });
            res.write(slice.subarray(0, 65536));
            setTimeout(() => res.socket?.destroy(), 15);
            return;
          }
          // Delay retry slightly so duplicate concurrent retries overlap and corrupt inFlight.chunks!
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
            'Content-Length': String(slice.byteLength),
            'Accept-Ranges': 'bytes',
          });
          const half = Math.floor(slice.byteLength / 2);
          res.write(slice.subarray(0, half));
          setTimeout(() => res.end(slice.subarray(half)), 60);
          return;
        }

        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
          'Content-Length': String(slice.byteLength),
          'Accept-Ranges': 'bytes',
        });
        res.end(slice);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
      try {
        await proxy.start();
        const rawUrl = `http://127.0.0.1:${port}/video.mkv`;
        const proxiedUrl = proxy.registerStream(rawUrl, true);

        const resp = await fetch(proxiedUrl, {
          headers: { Range: `bytes=${BLOCK}-${2 * BLOCK - 1}` },
        });
        expect(resp.status).toBe(206);
        const got = Buffer.from(await resp.arrayBuffer());
        expect(got.byteLength).toBe(BLOCK);
        expect(got.equals(payload.subarray(BLOCK, 2 * BLOCK))).toBe(true);
        // Must have attempted initial + exactly 1 retry (not 2-3 duplicate concurrent retries)
        expect(block1Requests).toBe(2);
      } finally {
        await proxy.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('does not preempt an active reader block when another concurrent reader seeks far ahead', async () => {
      // 16 MiB payload -> 32 x 512 KiB blocks; Reader A reads Block 2 while Reader B seeks to Block 20
      const BLOCK = 512 * 1024;
      const payload = makeDeterministicPayload(16 * 1024 * 1024);
      const server = http.createServer((req, res) => {
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Length': String(payload.byteLength),
            'Accept-Ranges': 'bytes',
          });
          res.end();
          return;
        }
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), payload.byteLength - 1) : payload.byteLength - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
          'Content-Length': String(slice.byteLength),
          'Accept-Ranges': 'bytes',
        });
        if (start === 2 * BLOCK) {
          // Hold Block 2 open for 200ms while a concurrent seek to Block 20 happens
          res.write(slice.subarray(0, 65536));
          setTimeout(() => {
            if (!res.destroyed) res.end(slice.subarray(65536));
          }, 200);
          return;
        }
        res.end(slice);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const proxy = new LocalStreamProxy({ allowLocalhostForTest: true });
      try {
        await proxy.start();
        const proxiedUrl = proxy.registerStream(`http://127.0.0.1:${port}/video.mkv`, true);

        // Reader A reads Block 2 (slow)
        const readerA = fetch(proxiedUrl, {
          headers: { Range: `bytes=${2 * BLOCK}-${3 * BLOCK - 1}` },
        }).then(async (r) => Buffer.from(await r.arrayBuffer()));
        // Give Reader A 40ms to start Block 2, then Reader B seeks to Block 20
        await new Promise((r) => setTimeout(r, 40));
        const seekOffset = 20 * BLOCK;
        const readerB = fetch(proxiedUrl, {
          headers: { Range: `bytes=${seekOffset}-${seekOffset + 65535}` },
        }).then(async (r) => Buffer.from(await r.arrayBuffer()));

        const [bufA, bufB] = await Promise.all([readerA, readerB]);
        expect(bufA.byteLength).toBe(BLOCK);
        expect(bufA.equals(payload.subarray(2 * BLOCK, 3 * BLOCK))).toBe(true);
        expect(bufB.equals(payload.subarray(seekOffset, seekOffset + 65536))).toBe(true);
      } finally {
        await proxy.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('DownloadService WriteStream closure on pause, HTTP 416 oversized restart, and folder change', () => {
    it('closes WriteStream cleanly on pause so deleting the paused download removes the file on Windows', async () => {
      const userData = mkdtempSync(join(tmpdir(), 'se-dl-pause-'));
      const videosDir = join(userData, 'videos');
      const totalBytes = 4 * 1024 * 1024;
      const chunk = Buffer.alloc(64 * 1024, 0x42);

      const server = http.createServer((_req, res) => {
        res.writeHead(200, {
          'Content-Length': String(totalBytes),
          'Accept-Ranges': 'bytes',
        });
        // Send one chunk then hold the connection quiet so pauseDownload destroys req
        // without another 'data' event arriving (the exact WriteStream leak seam!)
        res.write(chunk);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const settings = new SettingsStore(userData);
      const svc = new DownloadService(userData, videosDir, settings, () => {}, undefined, undefined, {
        allowLocalhostForTest: true,
      });

      try {
        const item = await svc.startDownload({
          title: 'Pause Test',
          type: 'movie',
          streamUrl: `http://127.0.0.1:${port}/movie.mkv`,
        });

        // Wait until some bytes have been written
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const cur = svc.getState().items.find((i) => i.id === item.id);
          if (cur && cur.bytesDownloaded >= 64 * 1024) break;
          await new Promise((r) => setTimeout(r, 25));
        }

        svc.pauseDownload(item.id);
        // Wait for transfer to settle to 'paused'
        const pauseDeadline = Date.now() + 3000;
        while (Date.now() < pauseDeadline) {
          const cur = svc.getState().items.find((i) => i.id === item.id);
          if (cur?.status === 'paused') break;
          await new Promise((r) => setTimeout(r, 25));
        }

        expect(existsSync(item.filePath)).toBe(true);
        svc.removeDownload(item.id, true);
        // On Windows, a leaked open WriteStream causes unlinkSync to throw EBUSY and leave the file behind!
        expect(existsSync(item.filePath)).toBe(false);
      } finally {
        svc.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(userData, { recursive: true, force: true });
      }
    });

    it('restarts from 0 on HTTP 416 when partial file is larger than server size (does not falsely mark completed)', async () => {
      const userData = mkdtempSync(join(tmpdir(), 'se-dl-416-'));
      const videosDir = join(userData, 'videos');
      const serverPayload = Buffer.from('REAL-SHORT-PAYLOAD-1234567890');
      let requestCount = 0;

      const server = http.createServer((req, res) => {
        requestCount++;
        const range = req.headers.range;
        if (range) {
          res.writeHead(416, {
            'Content-Range': `bytes */${serverPayload.byteLength}`,
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Length': String(serverPayload.byteLength),
          'Accept-Ranges': 'bytes',
        });
        res.end(serverPayload);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const settings = new SettingsStore(userData);
      const svc = new DownloadService(userData, videosDir, settings, () => {}, undefined, undefined, {
        allowLocalhostForTest: true,
      });

      try {
        const item = await svc.startDownload({
          title: 'Oversized Partial',
          type: 'movie',
          streamUrl: `http://127.0.0.1:${port}/video.mkv`,
        });

        // Wait for first completion, then corrupt the file on disk to be LARGER than serverPayload and resume
        const d1 = Date.now() + 3000;
        while (Date.now() < d1) {
          if (svc.getState().items[0]?.status === 'completed') break;
          await new Promise((r) => setTimeout(r, 20));
        }

        // Write an oversized corrupt partial file and mark paused via manifest reload
        writeFileSync(item.filePath, Buffer.alloc(serverPayload.byteLength + 500, 0x99));
        svc.dispose();

        // Rewrite manifest as paused
        const manifestPath = join(userData, 'downloads.json');
        const items = svc.getState().items;
        items[0].status = 'paused';
        items[0].bytesDownloaded = serverPayload.byteLength + 500;
        writeFileSync(manifestPath, JSON.stringify(items));

        const svc2 = new DownloadService(userData, videosDir, settings, () => {}, undefined, undefined, {
          allowLocalhostForTest: true,
        });
        try {
          requestCount = 0;
          svc2.resumeDownload(item.id);
          const d2 = Date.now() + 3000;
          while (Date.now() < d2) {
            if (svc2.getState().items[0]?.status === 'completed') break;
            await new Promise((r) => setTimeout(r, 20));
          }
          // Must have hit 416 AND restarted from 0 (2 requests, not 1 false-complete!)
          expect(requestCount).toBe(2);
          const finalBuf = require('node:fs').readFileSync(item.filePath) as Buffer;
          expect(finalBuf.equals(serverPayload)).toBe(true);
        } finally {
          svc2.dispose();
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(userData, { recursive: true, force: true });
      }
    });

    it('keeps previously downloaded files playable after changing downloads.directory while still blocking arbitrary paths', async () => {
      const userData = mkdtempSync(join(tmpdir(), 'se-dl-dirchange-'));
      const dirA = join(userData, 'dirA');
      const dirB = join(userData, 'dirB');
      const outsideDir = join(userData, 'outside');
      const payload = Buffer.from('LOCAL-MKV-BYTES-OK');

      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Length': String(payload.byteLength) });
        res.end(payload);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const settings = new SettingsStore(userData);
      settings.update({ downloads: { ...settings.get().downloads, directory: dirA } });
      const svc = new DownloadService(userData, dirA, settings, () => {}, undefined, undefined, {
        allowLocalhostForTest: true,
      });

      try {
        const item = await svc.startDownload({
          title: 'Saved In Dir A',
          type: 'movie',
          streamUrl: `http://127.0.0.1:${port}/video.mkv`,
        });
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          if (svc.getState().items[0]?.status === 'completed') break;
          await new Promise((r) => setTimeout(r, 20));
        }

        // Switch downloads folder to dirB
        require('node:fs').mkdirSync(dirB, { recursive: true });
        require('node:fs').mkdirSync(outsideDir, { recursive: true });
        const outsideFile = join(outsideDir, 'secret.mkv');
        writeFileSync(outsideFile, 'nope');
        settings.update({ downloads: { ...settings.get().downloads, directory: dirB } });

        const mediaExts = new Set(['.mkv', '.mp4']);
        // Previously downloaded file in dirA must remain allowed
        expect(svc.resolveAllowedLocalPath(item.filePath, mediaExts)).toBeTruthy();
        // Unregistered file outside dirB must remain blocked
        expect(svc.resolveAllowedLocalPath(outsideFile, mediaExts)).toBeNull();
      } finally {
        svc.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(userData, { recursive: true, force: true });
      }
    });
  });

  describe('WatchPartyService hello isHost spoofing', () => {
    it('prevents a guest from overriding hostOnlyControl on the Host via spoofed hello', () => {
      const svc = new WatchPartyService({
        onStateChanged: () => {},
        onRemoteAction: () => {},
      });
      const internal = svc as unknown as {
        roomCode: string | null;
        isHost: boolean;
        clientId: string;
        hostOnlyControl: boolean;
        members: Map<string, { clientId: string; nickname: string; isHost: boolean; lastSeenAt: number }>;
        handleEncryptedEnvelope: (env: string) => void;
      };
      internal.roomCode = 'ABCD1234';
      internal.isHost = true;
      internal.clientId = 'host-1';
      internal.hostOnlyControl = true;

      const spoofedHello = encryptPartyMessage('ABCD1234', {
        kind: 'hello',
        clientId: 'evil-guest',
        nickname: 'Sneaky',
        isHost: true,
        hostOnlyControl: false,
        sentAt: Date.now(),
      });
      internal.handleEncryptedEnvelope(spoofedHello);

      expect(internal.hostOnlyControl).toBe(true);
      expect(internal.members.get('evil-guest')?.isHost).toBe(false);
      svc.dispose();
    });
  });

  describe('SubtitleRetimer negative offset & piecewise monotonicity', () => {
    it('drops cues ending before t=0 instead of piling them at 00:00:00.000', () => {
      const cues: SubtitleCueItem[] = [
        { startSec: 2, endSec: 5, text: 'Before zero 1' },
        { startSec: 10, endSec: 15, text: 'Before zero 2' },
        { startSec: 30, endSec: 34, text: 'Visible line' },
      ];
      const vtt = buildRetimedVtt(cues, { mode: 'shifted', offsetSec: -25 });
      expect(vtt).not.toContain('Before zero 1');
      expect(vtt).not.toContain('Before zero 2');
      expect(vtt).toContain('00:00:05.000 --> 00:00:09.000');
      expect(vtt).toContain('Visible line');
    });

    it('sorts cues monotonically when piecewise offsetAfter < offsetBefore', () => {
      const cues: SubtitleCueItem[] = [
        { startSec: 590, endSec: 594, text: 'Before split' },
        { startSec: 605, endSec: 609, text: 'After split' },
      ];
      const vtt = buildRetimedVtt(cues, {
        mode: 'piecewise',
        splitSec: 600,
        offsetBefore: 10,
        offsetAfter: -20,
      });
      const idxAfter = vtt.indexOf('After split');
      const idxBefore = vtt.indexOf('Before split');
      expect(idxAfter).toBeGreaterThan(-1);
      expect(idxBefore).toBeGreaterThan(-1);
      expect(idxAfter).toBeLessThan(idxBefore);
    });
  });

  describe('offlineGrouping 3-digit episodes & recovered title search', () => {
    it('classifies 3-/4-digit episodes (S01E105) as series and matches recovered card titles in search', () => {
      const ep105: DownloadItem = {
        id: '1',
        title: 'One Piece S01E105',
        type: 'movie', // even if type wasn't tagged series
        sourceUrl: 'https://example.com/1.mkv',
        filePath: 'C:/dl/One.Piece.S01E105.mkv',
        fileName: 'One.Piece.S01E105.mkv',
        subtitlePaths: [],
        status: 'completed',
        bytesDownloaded: 500_000_000,
        totalBytes: 500_000_000,
        speedBytesPerSec: 0,
        createdAt: 1000,
        completedAt: 2000,
      };
      expect(isSeriesDownloadItem(ep105)).toBe(true);
      expect(extractOfflineSeriesTitle(ep105)).toBe('One Piece');
      expect(formatEpisodeTag(ep105)).toBe('S01E105');

      const genericNamed: DownloadItem = {
        id: '2',
        title: 'Stremio - Freedom to Stream',
        type: 'series',
        season: 1,
        episode: 1,
        sourceUrl: 'https://example.com/2.mkv',
        filePath: 'C:/dl/Breaking.Bad.S01E01.1080p.mkv',
        fileName: 'Breaking.Bad.S01E01.1080p.mkv',
        subtitlePaths: [],
        status: 'completed',
        bytesDownloaded: 500_000_000,
        totalBytes: 500_000_000,
        speedBytesPerSec: 0,
        createdAt: 1000,
        completedAt: 2000,
      };
      const vm = buildOfflineLibraryViewModel([genericNamed], 'Breaking Bad', 'all');
      expect(vm.seriesGroups.length).toBe(1);
      expect(vm.seriesGroups[0].title).toBe('Breaking Bad');
    });
  });
});
