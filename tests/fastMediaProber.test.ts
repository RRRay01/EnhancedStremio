import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  FastMediaProber,
  parseMatroskaSubtitleTracks,
  parseMp4SubtitleTracks,
  parseSubtitleTracksFromHeaderBuffer,
} from '../src/main/fastMediaProber';
import { LocalStreamProxy } from '../src/main/localStreamProxy';
import { toContentProbeCacheKey } from '../src/main/streamPickerService';
import { StreamUrlResolver } from '../src/main/streamUrlResolver';

function encodeVintSize(len: number): Buffer {
  if (len < 0x7f) return Buffer.from([0x80 | len]);
  return Buffer.from([0x40 | ((len >> 8) & 0x3f), len & 0xff]);
}

function ebmlElem(idBytes: number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), encodeVintSize(payload.length), payload]);
}

function buildSyntheticMkvBuffer(): Buffer {
  const ebmlHeader = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x86, 0x81, 0x01]));
  const videoTrack = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0x83], Buffer.from([0x01])), // video
      ebmlElem([0x86], Buffer.from('V_MPEGH/ISO/HEVC', 'utf8')),
    ]),
  );
  const arabicAssTrack = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0x83], Buffer.from([0x11])), // subtitle
      ebmlElem([0x86], Buffer.from('S_TEXT/ASS', 'utf8')),
      ebmlElem([0x22, 0xb5, 0x9c], Buffer.from('ara', 'utf8')),
      ebmlElem([0x53, 0x6e], Buffer.from('Arabic (Saudi)', 'utf8')),
    ]),
  );
  const engSrtTrack = ebmlElem(
    [0xae],
    Buffer.concat([
      ebmlElem([0x83], Buffer.from([0x11])),
      ebmlElem([0x86], Buffer.from('S_TEXT/UTF8', 'utf8')),
      ebmlElem([0x22, 0xb5, 0x9d], Buffer.from('en-US', 'utf8')),
    ]),
  );
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], Buffer.concat([videoTrack, arabicAssTrack, engSrtTrack]));
  const segment = ebmlElem([0x18, 0x53, 0x80, 0x67], tracks);
  return Buffer.concat([ebmlHeader, segment]);
}

function mp4Box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, payload]);
}

function buildSyntheticMp4Buffer(): Buffer {
  const ftyp = mp4Box('ftyp', Buffer.from('isom\0\0\0\0isom', 'ascii'));
  // Packed ISO-639-2 'ara': a=1, r=18, a=1 => (1<<10)|(18<<5)|1 = 0x0641
  const mdhdData = Buffer.alloc(24);
  mdhdData.writeUInt16BE(0x0641, 20);
  const mdhd = mp4Box('mdhd', mdhdData);
  const hdlrData = Buffer.alloc(30);
  hdlrData.write('sbtl', 8, 4, 'ascii');
  hdlrData.write('Arabic', 24, 'utf8');
  const hdlr = mp4Box('hdlr', hdlrData);
  const mdia = mp4Box('mdia', Buffer.concat([mdhd, hdlr]));
  const trak = mp4Box('trak', mdia);
  const moov = mp4Box('moov', trak);
  return Buffer.concat([ftyp, moov]);
}

describe('fastMediaProber', () => {
  it('parses Matroska EBML embedded subtitle tracks in-memory', () => {
    const buf = buildSyntheticMkvBuffer();
    const res = parseMatroskaSubtitleTracks(buf);
    expect(res.isMatroska).toBe(true);
    expect(res.foundTracks).toBe(true);
    expect(res.tracks).toHaveLength(2);
    expect(res.tracks[0]).toMatchObject({
      language: 'ara',
      title: 'Arabic (Saudi)',
      codec: 'ass',
      isAss: true,
    });
    expect(res.tracks[1]).toMatchObject({
      language: 'en',
      codec: 'subrip',
      isAss: false,
    });
  });

  it('parses MP4 moov/trak subtitle tracks in-memory', () => {
    const buf = buildSyntheticMp4Buffer();
    const res = parseMp4SubtitleTracks(buf);
    expect(res.isMp4).toBe(true);
    expect(res.foundMoov).toBe(true);
    expect(res.tracks).toHaveLength(1);
    expect(res.tracks[0]).toMatchObject({
      language: 'ara',
      title: 'Arabic',
      codec: 'mov_text',
      isAss: false,
    });
  });

  it('probes an HTTP Range MKV stream without spawning ffprobe', async () => {
    const mkv = buildSyntheticMkvBuffer();
    const server = http.createServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Content-Range': `bytes 0-${mkv.length - 1}/${mkv.length}`,
        'Content-Length': mkv.length,
      });
      res.end(mkv);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address() as { port: number };
    const prober = new FastMediaProber();
    try {
      const result = await prober.probeUrl(`http://127.0.0.1:${addr.port}/ep.mkv`, 3000);
      expect(result).not.toBeNull();
      expect(result!.tracks).toHaveLength(2);
      expect(result!.tracks[0].language).toBe('ara');
      expect(result!.tracks[0].isAss).toBe(true);
    } finally {
      prober.dispose();
      server.close();
    }
  });

  it('stops streaming early once MKV Tracks arrives instead of reading full 256 KiB', async () => {
    const mkvHeader = buildSyntheticMkvBuffer();
    const padded = Buffer.concat([mkvHeader, Buffer.alloc(240 * 1024, 0x00)]);
    const server = http.createServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'video/x-matroska',
        'Content-Range': `bytes 0-${padded.length - 1}/${padded.length}`,
        'Content-Length': padded.length,
      });
      // Drip in 4 KiB chunks so incremental parser triggers early abort
      let offset = 0;
      const sendNext = () => {
        if (res.destroyed || offset >= padded.length) {
          if (!res.destroyed) res.end();
          return;
        }
        const chunk = padded.subarray(offset, offset + 4096);
        offset += 4096;
        res.write(chunk);
        setTimeout(sendNext, 2);
      };
      sendNext();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address() as { port: number };
    const prober = new FastMediaProber();
    try {
      const result = await prober.probeUrl(`http://127.0.0.1:${addr.port}/big.mkv`, 3000);
      expect(result).not.toBeNull();
      expect(result!.tracks).toHaveLength(2);
      expect(result!.bytesRead).toBeLessThan(32 * 1024);
    } finally {
      prober.dispose();
      server.close();
    }
  });

  it('parses RAM header buffer synchronously and shares content-identity cache keys across rotating Debrid URLs', () => {
    const mkv = buildSyntheticMkvBuffer();
    const ramParsed = parseSubtitleTracksFromHeaderBuffer(mkv);
    expect(ramParsed.parsed).toBe(true);
    expect(ramParsed.tracks).toHaveLength(2);

    const k1 = toContentProbeCacheKey(
      {
        url: 'https://torrentio.strem.fun/resolve/torbox/TOKEN_A/abc/0',
        behaviorHints: { filename: 'Jujutsu.Kaisen.S02E14.1080p.WEB-DL.mkv', videoSize: 1_450_000_000 },
      },
      'url:https://torrentio.strem.fun/resolve/torbox/TOKEN_A/abc/0',
    );
    const k2 = toContentProbeCacheKey(
      {
        url: 'https://stremio.torbox.app/dl/TOKEN_B/xyz',
        behaviorHints: { filename: 'Jujutsu.Kaisen.S02E14.1080p.WEB-DL.mkv', videoSize: 1_450_000_000 },
      },
      'url:https://stremio.torbox.app/dl/TOKEN_B/xyz',
    );
    expect(k1).toBe(k2);
    expect(k1.startsWith('fn:')).toBe(true);
    expect(k1).not.toContain('TOKEN_A');

    const resolver = new StreamUrlResolver();
    resolver.seedResolvedUrl('https://addon.example/resolve/1', 'https://cdn.example/file.mkv', 8192);
    expect(resolver.getCachedFinalUrl('https://addon.example/resolve/1')).toBe('https://cdn.example/file.mkv');

    const proxy = new LocalStreamProxy();
    proxy.seedResolvedUrl('https://addon.example/resolve/1', 'https://cdn.example/file.mkv');
    expect(proxy.getCachedFinalUrl('https://addon.example/resolve/1')).toBe('https://cdn.example/file.mkv');
    proxy.dispose();
  });
});
