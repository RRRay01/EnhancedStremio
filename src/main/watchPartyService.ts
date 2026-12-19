import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type {
  WatchPartyChatMessage,
  WatchPartyMember,
  WatchPartyPlaybackState,
  WatchPartyRemoteAction,
  WatchPartyState,
} from '../shared/types';
import {
  encodeMqttConnect,
  encodeMqttDisconnect,
  encodeMqttPingReq,
  encodeMqttPublish,
  encodeMqttSubscribe,
  MqttPacketDecoder,
} from '../shared/mqttPacket';
import {
  buildInviteLink,
  computeExpectedPartyTime,
  decryptPartyMessage,
  deriveTopicId,
  encryptPartyMessage,
  formatRoomCode,
  generateRoomCode,
  normalizeRoomCode,
} from '../shared/watchPartyCrypto';
import { estimateRelayTransitSec } from '../shared/watchPartySync';

const DEFAULT_MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
] as const;
const MQTT_TOPIC_PREFIX = 'stremio-enhanced/wp/v1';
const MQTT_KEEPALIVE_SEC = 30;
const HEARTBEAT_INTERVAL_MS = 10_000;
const MEMBER_TIMEOUT_MS = 32_000;
const MAX_CHAT_HISTORY = 50;

type PartyWireMessage =
  | {
      kind: 'hello' | 'heartbeat' | 'leave';
      clientId: string;
      nickname: string;
      isHost: boolean;
      hostOnlyControl?: boolean;
      sentAt: number;
    }
  | {
      kind: 'policy';
      clientId: string;
      nickname: string;
      hostOnlyControl: boolean;
      sentAt: number;
    }
  | {
      kind: 'playback';
      playback: WatchPartyPlaybackState;
    }
  | {
      kind: 'chat';
      id: string;
      clientId: string;
      nickname: string;
      text: string;
      sentAt: number;
    };

export interface WatchPartyCallbacks {
  onStateChanged: (state: WatchPartyState) => void;
  onRemoteAction: (action: WatchPartyRemoteAction) => void;
}

/**
 * Zero-server, end-to-end encrypted (AES-256-GCM) Watch Party service.
 *
 * Uses bidirectional MQTT-over-WSS pub-sub (`broker.emqx.io` with automatic failover to
 * `broker.hivemq.com`) by default so there are no per-IP daily message quotas and sync
 * latency stays under ~50ms. Also supports user-configured custom `wss://` (MQTT) or
 * `https://` (self-hosted ntfy) relays.
 * Never transmits Debrid/TorBox URLs or Stremio auth keys — only media IDs and timestamps.
 */
export class WatchPartyService {
  private readonly clientId = randomBytes(8).toString('hex');
  private readonly httpsAgent = new https.Agent({ family: 4, keepAlive: true, maxSockets: 4 });
  private readonly httpAgent = new http.Agent({ family: 4, keepAlive: true, maxSockets: 4 });

  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private customRelayUrl = '';
  private activeTransport: 'mqtt' | 'ntfy' = 'mqtt';
  private mqttBrokerIndex = 0;
  private mqttReady = false;
  private lastPingSentAt = 0;
  private readonly mqttDecoder = new MqttPacketDecoder();

  private roomCode: string | null = null;
  private topicId: string | null = null;
  private isHost = false;
  private hostClientId: string | null = null;
  private hostOnlyControl = true;
  private nickname = 'Viewer';
  private status: WatchPartyState['status'] = 'idle';
  private error: string | undefined;
  private latencyMs: number | undefined;

  private readonly members = new Map<string, WatchPartyMember>();
  private chat: WatchPartyChatMessage[] = [];
  private remotePlayback: WatchPartyPlaybackState | null = null;
  private lastLocalPlayback: WatchPartyPlaybackState | null = null;
  private lastPublishedAt = 0;
  private suppressBroadcastUntil = 0;
  private sessionGen = 0;
  private disposed = false;

  constructor(private readonly callbacks: WatchPartyCallbacks) {}

  setRelayOrigin(customRelayUrl: string): void {
    const clean = customRelayUrl.trim().replace(/\/+$/, '');
    this.customRelayUrl = clean;
    this.mqttBrokerIndex = 0;
    if (/^https?:\/\//i.test(clean)) {
      this.activeTransport = 'ntfy';
    } else {
      this.activeTransport = 'mqtt';
    }
  }

  getState(): WatchPartyState {
    return {
      status: this.status,
      roomCode: this.roomCode ?? undefined,
      inviteLink: this.roomCode ? buildInviteLink(this.roomCode) : undefined,
      isHost: this.isHost,
      hostOnlyControl: this.hostOnlyControl,
      clientId: this.clientId,
      nickname: this.nickname,
      members: Array.from(this.members.values()).sort(
        (a, b) => Number(b.isHost) - Number(a.isHost) || a.nickname.localeCompare(b.nickname),
      ),
      remotePlayback: this.remotePlayback ? { ...this.remotePlayback } : null,
      chat: [...this.chat],
      latencyMs: this.latencyMs,
      error: this.error,
    };
  }

  async createRoom(options?: {
    nickname?: string;
    hostOnlyControl?: boolean;
    customRelayUrl?: string;
  }): Promise<WatchPartyState> {
    await this.leaveRoom();
    if (options?.customRelayUrl !== undefined) {
      this.setRelayOrigin(options.customRelayUrl);
    }
    this.nickname = options?.nickname?.trim().slice(0, 24) || this.nickname || 'Host';
    this.isHost = true;
    this.hostClientId = this.clientId;
    this.hostOnlyControl = options?.hostOnlyControl ?? true;
    this.roomCode = generateRoomCode();
    this.topicId = deriveTopicId(this.roomCode);
    this.chat = [];
    this.remotePlayback = null;
    this.error = undefined;

    this.members.clear();
    this.members.set(this.clientId, {
      clientId: this.clientId,
      nickname: this.nickname,
      isHost: true,
      lastSeenAt: Date.now(),
    });
    this.pushSystemChat(`Watch Party created · Code ${this.roomCode}`);

    await this.connectRelay();
    return this.getState();
  }

  async joinRoom(request: {
    code: string;
    nickname?: string;
    customRelayUrl?: string;
  }): Promise<WatchPartyState> {
    const norm = normalizeRoomCode(request.code);
    if (!norm) {
      this.status = 'error';
      this.error = 'Invalid Watch Party code.';
      this.emitState();
      return this.getState();
    }

    await this.leaveRoom();
    if (request.customRelayUrl !== undefined) {
      this.setRelayOrigin(request.customRelayUrl);
    }
    this.nickname = request.nickname?.trim().slice(0, 24) || this.nickname || 'Guest';
    this.isHost = false;
    this.hostClientId = null;
    this.hostOnlyControl = true;
    this.roomCode = formatRoomCode(norm);
    this.topicId = deriveTopicId(norm);
    this.chat = [];
    this.remotePlayback = null;
    this.error = undefined;

    this.members.clear();
    this.members.set(this.clientId, {
      clientId: this.clientId,
      nickname: this.nickname,
      isHost: false,
      lastSeenAt: Date.now(),
    });
    this.pushSystemChat(`Joining Watch Party ${this.roomCode}...`);

    await this.connectRelay();
    return this.getState();
  }

  async leaveRoom(): Promise<WatchPartyState> {
    this.sessionGen++;
    if (this.roomCode && this.topicId && this.status === 'connected') {
      void this.publishWire({
        kind: 'leave',
        clientId: this.clientId,
        nickname: this.nickname,
        isHost: this.isHost,
        sentAt: Date.now(),
      });
      if (this.activeTransport === 'mqtt' && this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(encodeMqttDisconnect());
        } catch {
          // Ignore disconnect send error
        }
      }
    }
    this.cleanupConnection();
    this.roomCode = null;
    this.topicId = null;
    this.isHost = false;
    this.hostClientId = null;
    this.status = 'idle';
    this.error = undefined;
    this.latencyMs = undefined;
    this.remotePlayback = null;
    this.lastLocalPlayback = null;
    this.members.clear();
    this.chat = [];
    this.emitState();
    return this.getState();
  }

  async setHostOnlyControl(hostOnly: boolean): Promise<WatchPartyState> {
    if (!this.isHost || !this.roomCode) return this.getState();
    this.hostOnlyControl = Boolean(hostOnly);
    this.pushSystemChat(
      this.hostOnlyControl
        ? 'Host-only playback control enabled.'
        : 'Shared playback control enabled (anyone can pause/seek).',
    );
    this.emitState();
    await this.publishWire({
      kind: 'policy',
      clientId: this.clientId,
      nickname: this.nickname,
      hostOnlyControl: this.hostOnlyControl,
      sentAt: Date.now(),
    });
    return this.getState();
  }

  async sendChat(text: string): Promise<void> {
    const clean = text.trim().slice(0, 280);
    if (!clean || !this.roomCode || this.status !== 'connected') return;

    const msg: WatchPartyChatMessage = {
      id: randomBytes(6).toString('hex'),
      clientId: this.clientId,
      nickname: this.nickname,
      text: clean,
      sentAt: Date.now(),
    };
    this.appendChat(msg);
    this.emitState();

    await this.publishWire({
      kind: 'chat',
      ...msg,
    });
  }

  async publishPlaybackState(input: {
    inPlayer?: boolean;
    imdbId?: string;
    type?: 'movie' | 'series';
    videoId?: string;
    season?: number;
    episode?: number;
    title?: string;
    timeSec?: number;
    paused?: boolean;
    playbackRate?: number;
    infoHash?: string;
    fileIdx?: number;
    filename?: string;
    bingeGroup?: string;
    isHeartbeat?: boolean;
    force?: boolean;
  }): Promise<void> {
    if (!this.roomCode || this.status !== 'connected') return;

    if (input.inPlayer === false || !input.imdbId) {
      this.lastLocalPlayback = null;
      return;
    }

    const playback: WatchPartyPlaybackState = {
      imdbId: input.imdbId,
      type: input.type === 'movie' ? 'movie' : 'series',
      videoId: input.videoId,
      season: input.season,
      episode: input.episode,
      title: input.title,
      timeSec: Math.max(0, input.timeSec ?? 0),
      paused: Boolean(input.paused),
      playbackRate: input.playbackRate ?? 1,
      sentAt: Date.now(),
      senderId: this.clientId,
      senderName: this.nickname,
      infoHash: input.infoHash,
      fileIdx: input.fileIdx,
      filename: input.filename,
      bingeGroup: input.bingeGroup,
      isHeartbeat: input.isHeartbeat ? true : undefined,
    };
    // Always track what this client is currently playing (even for guests in host-only mode)
    // so incoming host pause/seek commands emit 'sync' instead of re-navigating!
    this.lastLocalPlayback = playback;

    // Enforce Host-Only Control when enabled
    if (this.hostOnlyControl && !this.isHost) return;
    if (!input.force && Date.now() < this.suppressBroadcastUntil) return;

    const now = Date.now();
    if (!input.force && now - this.lastPublishedAt < 900) return;
    this.lastPublishedAt = now;

    await this.publishWire({
      kind: 'playback',
      playback,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.sessionGen++;
    this.cleanupConnection();
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }

  private emitState(): void {
    this.callbacks.onStateChanged(this.getState());
  }

  private pushSystemChat(text: string): void {
    this.appendChat({
      id: randomBytes(5).toString('hex'),
      clientId: 'system',
      nickname: 'Party',
      text,
      sentAt: Date.now(),
      system: true,
    });
  }

  private appendChat(msg: WatchPartyChatMessage): void {
    this.chat.push(msg);
    if (this.chat.length > MAX_CHAT_HISTORY) {
      this.chat = this.chat.slice(-MAX_CHAT_HISTORY);
    }
  }

  private cleanupConnection(): void {
    this.mqttReady = false;
    this.mqttDecoder.reset();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private getMqttTopic(): string {
    return `${MQTT_TOPIC_PREFIX}/${this.topicId ?? ''}`;
  }

  private async connectRelay(expectedGen = this.sessionGen): Promise<void> {
    if (!this.topicId || !this.roomCode || this.disposed || expectedGen !== this.sessionGen) return;
    if (this.activeTransport === 'ntfy') {
      await this.connectNtfyRelay(expectedGen);
      return;
    }

    const brokers = /^wss?:\/\//i.test(this.customRelayUrl)
      ? [this.customRelayUrl]
      : [...DEFAULT_MQTT_BROKERS];

    for (let attempt = 0; attempt < brokers.length; attempt++) {
      if (!this.roomCode || this.disposed || expectedGen !== this.sessionGen) return;
      const idx = (this.mqttBrokerIndex + attempt) % brokers.length;
      const ok = await this.connectMqttBroker(brokers[idx], expectedGen);
      if (expectedGen !== this.sessionGen) return;
      if (ok) {
        this.mqttBrokerIndex = idx;
        return;
      }
    }

    if (
      expectedGen === this.sessionGen &&
      this.roomCode &&
      !this.disposed &&
      this.status !== 'connected'
    ) {
      this.status = 'error';
      this.error = 'Could not reach Watch Party relay.';
      this.emitState();
    }
  }

  private async connectMqttBroker(brokerUrl: string, expectedGen: number): Promise<boolean> {
    if (!this.topicId || !this.roomCode || this.disposed || expectedGen !== this.sessionGen) {
      return false;
    }
    this.cleanupConnection();

    this.status = 'connecting';
    this.error = undefined;
    this.emitState();

    const topic = this.getMqttTopic();
    const mqttClientId = `se${this.clientId}`;

    return new Promise<boolean>((resolve) => {
      let resolved = false;
      const done = (ok: boolean) => {
        if (!resolved) {
          resolved = true;
          resolve(ok);
        }
      };

      const timeout = setTimeout(() => {
        if (this.ws === ws && !this.mqttReady) {
          try {
            ws.close();
          } catch {
            // Ignore close errors
          }
          if (this.ws === ws) this.ws = null;
        }
        done(false);
      }, 5500);

      let ws: WebSocket;
      try {
        ws = new WebSocket(brokerUrl, 'mqtt');
        ws.binaryType = 'arraybuffer';
        this.ws = ws;

        const closeAndFail = () => {
          clearTimeout(timeout);
          try {
            ws.close();
          } catch {
            // Ignore close error
          }
          if (this.ws === ws) this.ws = null;
          done(false);
        };

        ws.addEventListener('open', () => {
          if (this.ws !== ws || this.disposed || expectedGen !== this.sessionGen) return;
          try {
            ws.send(encodeMqttConnect(mqttClientId, MQTT_KEEPALIVE_SEC));
          } catch {
            closeAndFail();
          }
        });

        ws.addEventListener('message', (event) => {
          if (this.ws !== ws || this.disposed || expectedGen !== this.sessionGen) return;
          const handleBytes = (bytes: Uint8Array) => {
            if (this.ws !== ws || this.disposed || expectedGen !== this.sessionGen) return;
            const packets = this.mqttDecoder.push(bytes);
            for (const pkt of packets) {
              if (pkt.type === 'connack') {
                if (pkt.returnCode === 0) {
                  try {
                    ws.send(encodeMqttSubscribe(1, topic));
                  } catch {
                    closeAndFail();
                  }
                } else {
                  closeAndFail();
                }
              } else if (pkt.type === 'suback') {
                if (!this.mqttReady) {
                  clearTimeout(timeout);
                  this.mqttReady = true;
                  this.status = 'connected';
                  this.error = undefined;
                  this.emitState();
                  void this.publishWire({
                    kind: 'hello',
                    clientId: this.clientId,
                    nickname: this.nickname,
                    isHost: this.isHost,
                    hostOnlyControl: this.hostOnlyControl,
                    sentAt: Date.now(),
                  });
                  this.startHeartbeat();
                  done(true);
                }
              } else if (pkt.type === 'pingresp') {
                if (this.lastPingSentAt > 0) {
                  this.latencyMs = Math.max(1, Math.min(5000, Date.now() - this.lastPingSentAt));
                }
              } else if (pkt.type === 'publish' && pkt.payload) {
                try {
                  this.handleEncryptedEnvelope(pkt.payload);
                } catch {
                  // Ignore malformed decrypted frames
                }
              }
            }
          };

          const raw = event.data;
          if (raw instanceof ArrayBuffer) {
            handleBytes(new Uint8Array(raw));
          } else if (ArrayBuffer.isView(raw)) {
            handleBytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
          } else if (typeof Blob !== 'undefined' && raw instanceof Blob) {
            void raw.arrayBuffer().then((buf) => handleBytes(new Uint8Array(buf))).catch(() => {});
          }
        });

        ws.addEventListener('error', () => {
          clearTimeout(timeout);
          if (this.ws === ws && !this.mqttReady) {
            this.ws = null;
          }
          done(false);
        });

        ws.addEventListener('close', () => {
          clearTimeout(timeout);
          const wasReady = this.mqttReady;
          if (this.ws === ws) {
            this.ws = null;
            this.mqttReady = false;
          }
          done(false);
          if (
            wasReady &&
            expectedGen === this.sessionGen &&
            this.roomCode &&
            !this.disposed
          ) {
            this.status = 'connecting';
            this.emitState();
            this.reconnectTimer = setTimeout(() => {
              if (expectedGen === this.sessionGen && this.roomCode && !this.disposed) {
                void this.connectRelay(expectedGen);
              }
            }, 2500);
          }
        });
      } catch {
        clearTimeout(timeout);
        done(false);
      }
    });
  }

  private async connectNtfyRelay(expectedGen: number): Promise<void> {
    if (!this.topicId || !this.roomCode || this.disposed || expectedGen !== this.sessionGen) return;
    this.cleanupConnection();

    this.status = 'connecting';
    this.error = undefined;
    this.emitState();

    const wsBase = this.customRelayUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const wsUrl = `${wsBase}/${this.topicId}/ws`;

    await new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      let activeWs: WebSocket | null = null;
      const timeout = setTimeout(() => {
        if (activeWs) {
          try {
            activeWs.close();
          } catch {
            // Ignore close error
          }
          if (this.ws === activeWs) this.ws = null;
        }
        if (expectedGen === this.sessionGen && this.status === 'connecting') {
          this.status = 'error';
          this.error = 'Could not reach Watch Party relay.';
          this.emitState();
        }
        done();
      }, 7000);

      try {
        const ws = new WebSocket(wsUrl);
        activeWs = ws;
        this.ws = ws;

        ws.addEventListener('message', (event) => {
          if (this.ws !== ws || this.disposed || expectedGen !== this.sessionGen) return;
          try {
            const frame = JSON.parse(String(event.data)) as {
              event?: string;
              message?: string;
            };
            if (frame.event === 'open') {
              clearTimeout(timeout);
              this.status = 'connected';
              this.error = undefined;
              this.emitState();
              void this.publishWire({
                kind: 'hello',
                clientId: this.clientId,
                nickname: this.nickname,
                isHost: this.isHost,
                hostOnlyControl: this.hostOnlyControl,
                sentAt: Date.now(),
              });
              this.startHeartbeat();
              done();
            } else if (frame.event === 'message' && typeof frame.message === 'string') {
              this.handleEncryptedEnvelope(frame.message);
            }
          } catch {
            // Ignore malformed relay frames
          }
        });

        ws.addEventListener('error', () => {
          clearTimeout(timeout);
          if (
            this.ws === ws &&
            expectedGen === this.sessionGen &&
            this.roomCode &&
            !this.disposed
          ) {
            this.status = 'error';
            this.error = 'Watch Party relay connection interrupted.';
            this.emitState();
          }
          done();
        });

        ws.addEventListener('close', () => {
          clearTimeout(timeout);
          done();
          if (
            expectedGen === this.sessionGen &&
            this.roomCode &&
            !this.disposed &&
            this.ws === ws
          ) {
            this.ws = null;
            this.reconnectTimer = setTimeout(() => {
              if (expectedGen === this.sessionGen && this.roomCode && !this.disposed) {
                void this.connectRelay(expectedGen);
              }
            }, 3000);
          }
        });
      } catch (err) {
        clearTimeout(timeout);
        this.status = 'error';
        this.error = err instanceof Error ? err.message : 'Relay connection failed.';
        this.emitState();
        done();
      }
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.roomCode || this.status !== 'connected') return;
      const now = Date.now();
      const self = this.members.get(this.clientId);
      if (self) self.lastSeenAt = now;

      let changed = false;
      for (const [id, m] of this.members) {
        if (id !== this.clientId && now - m.lastSeenAt > MEMBER_TIMEOUT_MS) {
          this.members.delete(id);
          this.pushSystemChat(`${m.nickname} left the party.`);
          changed = true;
        }
      }
      if (changed) this.emitState();

      if (this.activeTransport === 'mqtt' && this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.lastPingSentAt = now;
          this.ws.send(encodeMqttPingReq());
        } catch {
          // Ignore ping failure; close event will trigger reconnect
        }
      }

      void this.publishWire({
        kind: 'heartbeat',
        clientId: this.clientId,
        nickname: this.nickname,
        isHost: this.isHost,
        hostOnlyControl: this.isHost ? this.hostOnlyControl : undefined,
        sentAt: now,
      });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private publishWire(payload: PartyWireMessage): Promise<boolean> {
    if (!this.roomCode || !this.topicId) return Promise.resolve(false);
    const envelope = encryptPartyMessage(this.roomCode, payload);

    if (this.activeTransport === 'mqtt') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.mqttReady) {
        return Promise.resolve(false);
      }
      try {
        this.ws.send(encodeMqttPublish(this.getMqttTopic(), envelope));
        return Promise.resolve(true);
      } catch {
        return Promise.resolve(false);
      }
    }

    let url: URL;
    try {
      url = new URL(`${this.customRelayUrl}/${this.topicId}`);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return Promise.resolve(false);
      }
    } catch {
      return Promise.resolve(false);
    }
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;

    return new Promise((resolve) => {
      let req: http.ClientRequest;
      try {
        req = mod.request(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || undefined,
            path: url.pathname + url.search,
            method: 'POST',
            agent: isHttps ? this.httpsAgent : this.httpAgent,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'Content-Length': Buffer.byteLength(envelope, 'utf8'),
              'X-Priority': '3',
            },
            timeout: 6000,
          },
          (res) => {
            res.resume();
            const code = res.statusCode ?? 500;
            if (code === 429 && !this.error) {
              this.error = 'Custom relay rate limit reached (HTTP 429).';
              this.emitState();
            }
            resolve(code < 300);
          },
        );
      } catch {
        resolve(false);
        return;
      }
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.end(envelope);
    });
  }

  private handleEncryptedEnvelope(envelope: string): void {
    if (!this.roomCode) return;
    const msg = decryptPartyMessage<PartyWireMessage>(this.roomCode, envelope);
    if (!msg || typeof msg !== 'object') return;

    const now = Date.now();

    if (msg.kind === 'hello' || msg.kind === 'heartbeat') {
      if (typeof msg.clientId !== 'string' || !msg.clientId || msg.clientId.length > 64) {
        return;
      }
      if (msg.clientId === this.clientId) {
        this.latencyMs = Math.max(1, Math.min(5000, now - msg.sentAt));
        return;
      }

      const safeNickname =
        typeof msg.nickname === 'string' && msg.nickname.trim()
          ? msg.nickname.trim().slice(0, 24)
          : 'Guest';

      // Prevent guests from spoofing isHost=true or overriding hostOnlyControl
      let trustedIsHost = false;
      if (!this.isHost && msg.isHost === true) {
        if (!this.hostClientId || this.hostClientId === msg.clientId) {
          this.hostClientId = msg.clientId;
          trustedIsHost = true;
        }
      }

      const wasPresent = this.members.has(msg.clientId);
      this.members.set(msg.clientId, {
        clientId: msg.clientId,
        nickname: safeNickname,
        isHost: trustedIsHost,
        lastSeenAt: now,
      });

      if (!this.isHost && trustedIsHost && typeof msg.hostOnlyControl === 'boolean') {
        this.hostOnlyControl = msg.hostOnlyControl;
      }

      if (!wasPresent) {
        this.pushSystemChat(`${safeNickname} joined the party.`);
        this.callbacks.onRemoteAction({
          kind: 'toast',
          message: `${safeNickname} joined Watch Party`,
        });
      }

      // Immediately announce ourselves back on peer 'hello' (or first discovery as Host)
      // using 'heartbeat' so two peers never ping-pong.
      if (msg.kind === 'hello' || (!wasPresent && this.isHost)) {
        void this.publishWire({
          kind: 'heartbeat',
          clientId: this.clientId,
          nickname: this.nickname,
          isHost: this.isHost,
          hostOnlyControl: this.isHost ? this.hostOnlyControl : undefined,
          sentAt: now,
        });
        if (this.isHost && this.lastLocalPlayback) {
          const liveTimeSec = computeExpectedPartyTime(
            this.lastLocalPlayback.timeSec,
            this.lastLocalPlayback.paused,
            this.lastLocalPlayback.sentAt,
            this.lastLocalPlayback.playbackRate,
            now,
          );
          void this.publishWire({
            kind: 'playback',
            playback: {
              ...this.lastLocalPlayback,
              timeSec: liveTimeSec,
              sentAt: now,
              isHeartbeat: undefined,
            },
          });
        }
      }

      this.emitState();
      return;
    }

    if (msg.kind === 'leave') {
      if (msg.clientId === this.clientId) return;
      if (this.members.delete(msg.clientId)) {
        this.pushSystemChat(`${msg.nickname} left the party.`);
        this.emitState();
      }
      return;
    }

    if (msg.kind === 'policy') {
      if (typeof msg.clientId !== 'string' || msg.clientId === this.clientId) return;
      // Only the verified room host may change hostOnlyControl policy (never accept from guests)
      const senderMember = this.members.get(msg.clientId);
      if (this.isHost || !senderMember?.isHost) return;
      const safeName =
        typeof msg.nickname === 'string' && msg.nickname.trim()
          ? msg.nickname.trim().slice(0, 24)
          : senderMember.nickname;
      this.hostOnlyControl = Boolean(msg.hostOnlyControl);
      this.pushSystemChat(
        this.hostOnlyControl
          ? `${safeName} set control to Host-Only.`
          : `${safeName} enabled Shared Control.`,
      );
      this.emitState();
      return;
    }

    if (msg.kind === 'chat') {
      if (typeof msg.clientId !== 'string' || msg.clientId === this.clientId) return;
      if (typeof msg.text !== 'string' || typeof msg.nickname !== 'string') return;
      const safeText = msg.text.trim().slice(0, 280);
      const safeNick = msg.nickname.trim().slice(0, 24) || 'Viewer';
      if (!safeText) return;
      this.appendChat({
        id: typeof msg.id === 'string' && msg.id ? msg.id : randomBytes(6).toString('hex'),
        clientId: msg.clientId,
        nickname: safeNick,
        text: safeText,
        sentAt: typeof msg.sentAt === 'number' && Number.isFinite(msg.sentAt) ? msg.sentAt : now,
      });
      this.callbacks.onRemoteAction({
        kind: 'toast',
        message: `${safeNick}: ${safeText.slice(0, 80)}`,
      });
      this.emitState();
      return;
    }

    if (msg.kind === 'playback') {
      const pb = msg.playback;
      if (!pb || typeof pb !== 'object' || typeof pb.senderId !== 'string' || pb.senderId === this.clientId) {
        return;
      }

      // Ignore guest or unknown/unauthenticated playback commands when Host-Only Control is active
      const senderMember = this.members.get(pb.senderId);
      if (this.hostOnlyControl && (this.isHost || !senderMember?.isHost)) {
        return;
      }

      // Estimate relay transit strictly from our own same-clock echo RTT (`latencyMs`).
      // Never subtract remote `pb.sentAt` from local `now`, because two PCs whose clocks differ
      // by 10-15s would jump ahead/behind by that offset whenever playing or resuming!
      const transitSec = estimateRelayTransitSec(this.latencyMs);
      const rate = Number.isFinite(pb.playbackRate) && pb.playbackRate > 0 ? pb.playbackRate : 1;
      const expectedTime = pb.paused
        ? Math.max(0, pb.timeSec)
        : Math.max(0, pb.timeSec + transitSec * rate);
      // Stamp with local `now` so any subsequent local buffering compensation is strictly same-clock.
      this.remotePlayback = { ...pb, timeSec: expectedTime, sentAt: now };
      this.suppressBroadcastUntil = now + 1500;

      // Check if we're on a different title/episode -> notify renderer to navigate
      const sameVideo =
        this.lastLocalPlayback &&
        this.lastLocalPlayback.imdbId === pb.imdbId &&
        (this.lastLocalPlayback.videoId || this.lastLocalPlayback.imdbId) ===
          (pb.videoId || pb.imdbId);

      if (!sameVideo && pb.imdbId) {
        this.callbacks.onRemoteAction({
          kind: 'navigate',
          imdbId: pb.imdbId,
          type: pb.type,
          videoId: pb.videoId,
          title: pb.title,
          timeSec: expectedTime,
          paused: pb.paused,
          playbackRate: pb.playbackRate,
          sentAt: now,
          infoHash: pb.infoHash,
          fileIdx: pb.fileIdx,
          filename: pb.filename,
          bingeGroup: pb.bingeGroup,
          message: `${pb.senderName} is watching ${pb.title || pb.imdbId}`,
        });
      } else {
        this.callbacks.onRemoteAction({
          kind: 'sync',
          imdbId: pb.imdbId,
          type: pb.type,
          videoId: pb.videoId,
          timeSec: expectedTime,
          paused: pb.paused,
          playbackRate: pb.playbackRate,
          sentAt: now,
          isHeartbeat: pb.isHeartbeat,
          message: pb.isHeartbeat
            ? undefined
            : `${pb.senderName} ${pb.paused ? 'paused' : 'synced'} at ${formatMmSs(expectedTime)}`,
        });
      }

      this.emitState();
    }
  }
}

function formatMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}
