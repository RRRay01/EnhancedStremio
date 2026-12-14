import { describe, expect, it } from 'vitest';
import {
  buildInviteLink,
  computeExpectedPartyTime,
  decryptPartyMessage,
  deriveTopicId,
  encryptPartyMessage,
  formatRoomCode,
  generateRoomCode,
  normalizeRoomCode,
} from '../src/shared/watchPartyCrypto';

describe('watchPartyCrypto', () => {
  it('generates clean 6-character XXX-XXX room codes without ambiguous characters', () => {
    for (let i = 0; i < 20; i++) {
      const code = generateRoomCode();
      expect(code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
      expect(code).not.toMatch(/[0O1IL]/);
    }
  });

  it('normalizes raw codes and stremio-enhanced:// invite links identically', () => {
    expect(normalizeRoomCode('k7m-4np')).toBe('K7M4NP');
    expect(normalizeRoomCode('stremio-enhanced://party/K7M-4NP')).toBe('K7M4NP');
    expect(formatRoomCode('K7M4NP')).toBe('K7M-4NP');
    expect(buildInviteLink('k7m4np')).toBe('stremio-enhanced://party/K7M-4NP');
    expect(normalizeRoomCode('ab')).toBeNull();
  });

  it('derives deterministic opaque topic IDs that never contain the room code', () => {
    const t1 = deriveTopicId('K7M-4NP');
    const t2 = deriveTopicId('k7m4np');
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^sep_[a-f0-9]{32}$/);
    expect(t1.toUpperCase()).not.toContain('K7M');
  });

  it('encrypts and decrypts payloads with AES-256-GCM and rejects wrong keys or tampering', () => {
    const code = 'K7M-4NP';
    const payload = { kind: 'chat', nickname: 'Ray', text: 'Ready for ep 17?', sentAt: 1700000000 };
    const env = encryptPartyMessage(code, payload);
    expect(env.startsWith('v1.')).toBe(true);
    expect(env).not.toContain('Ready');

    const decoded = decryptPartyMessage<typeof payload>('k7m4np', env);
    expect(decoded).toEqual(payload);

    // Wrong room code fails authentication
    expect(decryptPartyMessage('Z9X-2QR', env)).toBeNull();

    // Tampered ciphertext fails GCM auth tag
    const parts = env.split('.');
    parts[3] = `${parts[3].slice(0, -2)}AA`;
    expect(decryptPartyMessage(code, parts.join('.'))).toBeNull();
  });

  it('computes drift-compensated timestamps when playing vs paused', () => {
    const now = 10_000;
    // Playing: 1.5s ago at 120.0s -> expected 121.5s
    expect(computeExpectedPartyTime(120, false, now - 1500, 1, now)).toBeCloseTo(121.5, 2);
    // Paused: stays locked at 120.0s regardless of elapsed time
    expect(computeExpectedPartyTime(120, true, now - 4000, 1, now)).toBe(120);
  });
});
