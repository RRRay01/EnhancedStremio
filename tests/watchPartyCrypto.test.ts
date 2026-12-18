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
import {
  estimateRelayTransitSec,
  evaluatePartyDriftAction,
} from '../src/shared/watchPartySync';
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

describe('watchPartySync', () => {
  it('stays locked within deadband and applies hysteresis during active catchup', () => {
    const locked = evaluatePartyDriftAction({
      localTimeSec: 100.0,
      expectedTimeSec: 100.2,
      paused: false,
      isHeartbeat: true,
    });
    expect(locked.action).toBe('none');
    expect(locked.targetRate).toBe(1);

    // 0.18s drift: ignored when idle, still gently closed while catchup is active
    const idleSmall = evaluatePartyDriftAction({
      localTimeSec: 100.0,
      expectedTimeSec: 100.18,
      paused: false,
      isHeartbeat: true,
      catchupActive: false,
    });
    expect(idleSmall.action).toBe('none');

    const activeSmall = evaluatePartyDriftAction({
      localTimeSec: 100.0,
      expectedTimeSec: 100.18,
      paused: false,
      isHeartbeat: true,
      catchupActive: true,
    });
    expect(activeSmall.action).toBe('rate');
    expect(activeSmall.targetRate).toBeGreaterThan(1);

    // Releases cleanly once within 0.12s
    const released = evaluatePartyDriftAction({
      localTimeSec: 100.0,
      expectedTimeSec: 100.1,
      paused: false,
      isHeartbeat: true,
      catchupActive: true,
    });
    expect(released.action).toBe('none');
    expect(released.targetRate).toBe(1);
  });

  it('uses smooth pitch-preserving speed nudges for moderate heartbeat drift (0.25s..1.35s)', () => {
    const behind = evaluatePartyDriftAction({
      localTimeSec: 300.0,
      expectedTimeSec: 300.8,
      paused: false,
      isHeartbeat: true,
    });
    expect(behind.action).toBe('rate');
    expect(behind.targetRate).toBeGreaterThanOrEqual(1.025);
    expect(behind.targetRate).toBeLessThanOrEqual(1.06);

    const ahead = evaluatePartyDriftAction({
      localTimeSec: 301.0,
      expectedTimeSec: 300.0,
      paused: false,
      isHeartbeat: true,
    });
    expect(ahead.action).toBe('rate');
    expect(ahead.targetRate).toBeLessThanOrEqual(0.975);
    expect(ahead.targetRate).toBeGreaterThanOrEqual(0.94);

    // Preserves non-1.0 base playback speed
    const fastParty = evaluatePartyDriftAction({
      localTimeSec: 300.0,
      expectedTimeSec: 300.5,
      paused: false,
      isHeartbeat: true,
      baseRate: 1.25,
    });
    expect(fastParty.action).toBe('rate');
    expect(fastParty.targetRate).toBeGreaterThan(1.25);
  });

  it('triggers exact seeks for large heartbeat drift (>1.35s), explicit seeks (>0.45s), and paused drift (>0.25s)', () => {
    const bigHeartbeatDrift = evaluatePartyDriftAction({
      localTimeSec: 500.0,
      expectedTimeSec: 502.0,
      paused: false,
      isHeartbeat: true,
    });
    expect(bigHeartbeatDrift.action).toBe('seek');
    expect(bigHeartbeatDrift.exact).toBe(true);
    expect(bigHeartbeatDrift.targetTimeSec).toBe(502.0);
    expect(bigHeartbeatDrift.targetRate).toBe(1);

    const explicitDrift = evaluatePartyDriftAction({
      localTimeSec: 500.0,
      expectedTimeSec: 500.6,
      paused: false,
      isHeartbeat: false,
    });
    expect(explicitDrift.action).toBe('seek');
    expect(explicitDrift.exact).toBe(true);

    const pausedDrift = evaluatePartyDriftAction({
      localTimeSec: 500.0,
      expectedTimeSec: 500.4,
      paused: true,
      isHeartbeat: true,
    });
    expect(pausedDrift.action).toBe('seek');
    expect(pausedDrift.exact).toBe(true);

    const pausedLocked = evaluatePartyDriftAction({
      localTimeSec: 500.0,
      expectedTimeSec: 500.2,
      paused: true,
      isHeartbeat: false,
    });
    expect(pausedLocked.action).toBe('none');
  });

  it('estimates relay transit conservatively and clamps bounds', () => {
    expect(estimateRelayTransitSec(160)).toBeCloseTo(0.12, 3);
    expect(estimateRelayTransitSec(undefined)).toBeCloseTo(0.09, 3);
    expect(estimateRelayTransitSec(5)).toBe(0.03);
    expect(estimateRelayTransitSec(5000)).toBe(1.2);
  });
});
