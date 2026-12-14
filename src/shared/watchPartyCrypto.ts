import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';

// Unambiguous alphabet (excludes 0/O and 1/I/L for easy reading over voice chat)
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const KEY_SALT = Buffer.from('stremio-enhanced-watch-party-e2ee-v1', 'utf8');
const keyCache = new Map<string, Buffer>();

export function generateRoomCode(): string {
  const bytes = randomBytes(6);
  let raw = '';
  for (let i = 0; i < 6; i++) {
    raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
}

export function normalizeRoomCode(input: string): string | null {
  const cleaned = input
    .trim()
    .toUpperCase()
    .replace(/^STREMIO-ENHANCED:\/\/PARTY\//i, '')
    .replace(/[^A-Z0-9]/g, '');
  if (cleaned.length < 4 || cleaned.length > 16) return null;
  return cleaned;
}

export function formatRoomCode(normalized: string): string {
  if (normalized.length === 6) {
    return `${normalized.slice(0, 3)}-${normalized.slice(3)}`;
  }
  return normalized;
}

export function buildInviteLink(code: string): string {
  const norm = normalizeRoomCode(code);
  return `stremio-enhanced://party/${norm ? formatRoomCode(norm) : code.trim()}`;
}

/**
 * Derives an opaque relay topic ID so the public relay never sees the human room code.
 */
export function deriveTopicId(code: string): string {
  const norm = normalizeRoomCode(code) ?? code.trim().toUpperCase();
  return `sep_${createHash('sha256').update(`stremio-enhanced-party-topic:${norm}`).digest('hex').slice(0, 32)}`;
}

function getRoomKey(code: string): Buffer {
  const norm = normalizeRoomCode(code) ?? code.trim().toUpperCase();
  const cached = keyCache.get(norm);
  if (cached) return cached;
  const derived = scryptSync(norm, KEY_SALT, 32, { N: 16384, r: 8, p: 1 });
  if (keyCache.size > 32) {
    const oldest = keyCache.keys().next().value;
    if (oldest) keyCache.delete(oldest);
  }
  keyCache.set(norm, derived);
  return derived;
}

/**
 * Encrypts a Watch Party JSON message with AES-256-GCM.
 * Returns compact base64url envelope: `v1.<iv>.<tag>.<ciphertext>`.
 */
export function encryptPartyMessage(code: string, payload: unknown): string {
  const key = getRoomKey(code);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

/**
 * Decrypts and authenticates a Watch Party envelope. Returns `null` on wrong key or tampered data.
 */
export function decryptPartyMessage<T = unknown>(code: string, envelope: string): T | null {
  if (typeof envelope !== 'string' || !envelope.startsWith('v1.')) return null;
  const parts = envelope.split('.');
  if (parts.length !== 4) return null;

  try {
    const key = getRoomKey(code);
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    if (iv.byteLength !== 12 || tag.byteLength !== 16) return null;

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Computes the drift-compensated target playback timestamp for a remote state message.
 */
export function computeExpectedPartyTime(
  remoteTimeSec: number,
  paused: boolean,
  sentAtMs: number,
  playbackRate = 1,
  nowMs = Date.now(),
): number {
  if (paused) return Math.max(0, remoteTimeSec);
  const elapsedSec = Math.max(0, Math.min(15, (nowMs - sentAtMs) / 1000));
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  return Math.max(0, remoteTimeSec + elapsedSec * rate);
}
