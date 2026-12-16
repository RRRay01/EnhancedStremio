/**
 * Browser-safe decoder for Stremio Web's `#/player/<encodedStream>/...` hash.
 * Stremio Web serializes `<encodedStream>` as `encodeURIComponent(base64(zlib(JSON)))`.
 */

export interface DecodedStremioPlayerStream {
  name?: string;
  title?: string;
  description?: string;
  infoHash?: string;
  fileIdx?: number;
  behaviorHints?: {
    filename?: string;
    bingeGroup?: string;
  };
}

function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function inflateZlibBytesBrowser(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    void writer.write(copy).then(() => writer.close()).catch(() => {});
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

export async function decodeStremioPlayerStreamFromHash(
  hash: string,
): Promise<DecodedStremioPlayerStream | null> {
  try {
    const clean = hash.replace(/^#/, '');
    const parts = clean.split('/').filter(Boolean);
    if (parts[0]?.toLowerCase() !== 'player' || !parts[1]) return null;
    const rawSeg = decodeURIComponent(parts[1]);
    const bytes = base64ToBytes(rawSeg);
    if (bytes.length < 2) return null;

    let jsonText = '';
    // Zlib header starts with 0x78 (CMF: deflate 32K window)
    if (bytes[0] === 0x78) {
      const inflated = await inflateZlibBytesBrowser(bytes);
      if (!inflated) return null;
      jsonText = new TextDecoder().decode(inflated);
    } else {
      jsonText = new TextDecoder().decode(bytes);
    }

    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;

    const bh =
      parsed.behaviorHints && typeof parsed.behaviorHints === 'object'
        ? (parsed.behaviorHints as Record<string, unknown>)
        : undefined;

    return {
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      title: typeof parsed.title === 'string' ? parsed.title : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
      infoHash:
        typeof parsed.infoHash === 'string' && /^[a-f0-9]{32,40}$/i.test(parsed.infoHash.trim())
          ? parsed.infoHash.trim().toLowerCase()
          : undefined,
      fileIdx:
        typeof parsed.fileIdx === 'number' && Number.isInteger(parsed.fileIdx) && parsed.fileIdx >= 0
          ? parsed.fileIdx
          : undefined,
      behaviorHints: bh
        ? {
            filename: typeof bh.filename === 'string' ? bh.filename : undefined,
            bingeGroup: typeof bh.bingeGroup === 'string' ? bh.bingeGroup : undefined,
          }
        : undefined,
    };
  } catch {
    return null;
  }
}
