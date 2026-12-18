import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DownloadService } from '../src/main/downloadService';
import { SettingsStore } from '../src/main/settingsStore';

describe('DownloadService', () => {
  it('downloads a file + sidecar subtitle over HTTP and persists manifest', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'se-dl-test-'));
    const payload = Buffer.alloc(64 * 1024, 0x41);
    const subText = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nمرحبا بالعالم\n';

    const server = http.createServer((req, res) => {
      if (req.url === '/sub.vtt') {
        res.writeHead(200, { 'Content-Type': 'text/vtt' });
        res.end(subText);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/x-matroska',
        'Content-Length': payload.length,
      });
      res.end(payload);
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address() as { port: number };
    const settingsStore = new SettingsStore(tempDir);

    let completed = false;
    const service = new DownloadService(
      tempDir,
      join(tempDir, 'videos'),
      settingsStore,
      (state) => {
        if (state.items.some((i) => i.status === 'completed')) {
          completed = true;
        }
      },
      undefined,
      undefined,
      { allowLocalhostForTest: true },
    );

    try {
      const item = await service.startDownload({
        title: 'Test Anime',
        type: 'series',
        season: 1,
        episode: 3,
        streamUrl: `http://127.0.0.1:${addr.port}/video.mkv`,
        subtitleUrl: `http://127.0.0.1:${addr.port}/sub.vtt`,
        subtitleLang: 'ara',
      });

      // Wait for transfer + sidecar subtitle to finish
      const deadline = Date.now() + 4000;
      while (!completed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      await new Promise((r) => setTimeout(r, 80));

      const state = service.getState();
      const finished = state.items.find((i) => i.id === item.id);
      expect(finished?.status).toBe('completed');
      expect(finished?.bytesDownloaded).toBe(payload.length);
      expect(existsSync(finished!.filePath)).toBe(true);
      expect(readFileSync(finished!.filePath).length).toBe(payload.length);
      expect(finished!.subtitlePaths.length).toBe(1);
      expect(readFileSync(finished!.subtitlePaths[0], 'utf8')).toContain('مرحبا بالعالم');
    } finally {
      service.dispose();
      server.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
