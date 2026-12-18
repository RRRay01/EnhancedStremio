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
import type { WatchPartyRemoteAction } from '../src/shared/types';
import { WatchPartyService } from '../src/main/watchPartyService';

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

  it('ignores 15s cross-PC clock skew when receiving live playback updates and suppresses heartbeat toasts', () => {
    const actions: WatchPartyRemoteAction[] = [];
    const svc = new WatchPartyService({
      onStateChanged: () => {},
      onRemoteAction: (a) => actions.push(a),
    });

    // Configure guest state directly without network sockets
    const internals = svc as unknown as {
      roomCode: string;
      status: string;
      isHost: boolean;
      latencyMs: number;
      lastLocalPlayback: Record<string, unknown>;
      handleEncryptedEnvelope: (env: string) => void;
    };
    internals.roomCode = 'K7M-4NP';
    internals.status = 'connected';
    internals.isHost = false;
    internals.latencyMs = 160;
    internals.lastLocalPlayback = {
      imdbId: 'tt0944947',
      type: 'series',
      videoId: 'tt0944947:1:1',
      timeSec: 120,
      paused: false,
      playbackRate: 1,
      sentAt: Date.now(),
      senderId: 'guest',
      senderName: 'Guest',
    };

    // Register host-1 in the room before host-only playback updates arrive
    const hostHelloEnv = encryptPartyMessage('K7M-4NP', {
      kind: 'hello',
      clientId: 'host-1',
      nickname: 'Host',
      isHost: true,
      hostOnlyControl: true,
      sentAt: Date.now(),
    });
    internals.handleEncryptedEnvelope(hostHelloEnv);
    actions.length = 0;

    // Host PC clock is 15 seconds behind Guest PC clock!
    const hostSkewedSentAt = Date.now() - 15_000;
    const resumeEnv = encryptPartyMessage('K7M-4NP', {
      kind: 'playback',
      playback: {
        imdbId: 'tt0944947',
        type: 'series',
        videoId: 'tt0944947:1:1',
        timeSec: 120,
        paused: false,
        playbackRate: 1,
        sentAt: hostSkewedSentAt,
        senderId: 'host-1',
        senderName: 'Host',
      },
    });
    internals.handleEncryptedEnvelope(resumeEnv);

    expect(actions.length).toBe(1);
    expect(actions[0].kind).toBe('sync');
    // Must only add ~halfRtt (0.08s), NOT +15s of cross-PC clock skew!
    expect(actions[0].timeSec).toBeGreaterThanOrEqual(120);
    expect(actions[0].timeSec).toBeLessThan(120.5);
    expect(actions[0].message).toBeDefined();

    // Heartbeat updates must NOT emit toast messages
    const hbEnv = encryptPartyMessage('K7M-4NP', {
      kind: 'playback',
      playback: {
        imdbId: 'tt0944947',
        type: 'series',
        videoId: 'tt0944947:1:1',
        timeSec: 128,
        paused: false,
        playbackRate: 1,
        sentAt: hostSkewedSentAt,
        senderId: 'host-1',
        senderName: 'Host',
        isHeartbeat: true,
      },
    });
    internals.handleEncryptedEnvelope(hbEnv);

    expect(actions.length).toBe(2);
    expect(actions[1].isHeartbeat).toBe(true);
    expect(actions[1].message).toBeUndefined();
    expect(actions[1].timeSec).toBeLessThan(128.5);

    svc.dispose();
  });
});
