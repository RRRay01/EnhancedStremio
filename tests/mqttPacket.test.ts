import { afterEach, describe, expect, it } from 'vitest';
import {
  encodeMqttConnect,
  encodeMqttDisconnect,
  encodeMqttPingReq,
  encodeMqttPublish,
  encodeMqttSubscribe,
  encodeRemainingLength,
  MqttPacketDecoder,
} from '../src/shared/mqttPacket';
import { WatchPartyService } from '../src/main/watchPartyService';
import type { WatchPartyRemoteAction, WatchPartyState } from '../src/shared/types';

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

describe('MQTT 3.1.1 packet codec', () => {
  it('encodes remaining length across 1-byte and multi-byte boundaries', () => {
    expect(Array.from(encodeRemainingLength(0))).toEqual([0x00]);
    expect(Array.from(encodeRemainingLength(127))).toEqual([0x7f]);
    expect(Array.from(encodeRemainingLength(128))).toEqual([0x80, 0x01]);
    expect(Array.from(encodeRemainingLength(16383))).toEqual([0xff, 0x7f]);
    expect(Array.from(encodeRemainingLength(16384))).toEqual([0x80, 0x80, 0x01]);
    expect(() => encodeRemainingLength(-1)).toThrow();
    expect(() => encodeRemainingLength(268_435_456)).toThrow();
  });

  it('encodes valid CONNECT, SUBSCRIBE, PINGREQ, and DISCONNECT frames', () => {
    const connect = encodeMqttConnect('se1234567890abcdef', 30);
    expect(connect[0]).toBe(0x10);
    // Protocol name "MQTT"
    expect(connect.slice(2, 8)).toEqual(Uint8Array.from([0x00, 0x04, 0x4d, 0x51, 0x54, 0x54]));
    expect(connect[8]).toBe(0x04); // MQTT 3.1.1
    expect(connect[9]).toBe(0x02); // Clean Session
    expect(connect[10]).toBe(0x00);
    expect(connect[11]).toBe(30);

    const subscribe = encodeMqttSubscribe(1, 'stremio-enhanced/wp/v1/abc');
    expect(subscribe[0]).toBe(0x82);
    expect(subscribe[subscribe.length - 1]).toBe(0x00); // QoS 0

    expect(Array.from(encodeMqttPingReq())).toEqual([0xc0, 0x00]);
    expect(Array.from(encodeMqttDisconnect())).toEqual([0xe0, 0x00]);
  });

  it('round-trips PUBLISH packets including multi-byte UTF-8 and long encrypted payloads', () => {
    const decoder = new MqttPacketDecoder();
    const topic = 'stremio-enhanced/wp/v1/room-topic-42';
    const payload = `v1.${'A'.repeat(320)}.🎬`;
    const encoded = encodeMqttPublish(topic, payload);
    const decoded = decoder.push(encoded);
    expect(decoded).toEqual([{ type: 'publish', topic, payload }]);
  });

  it('decodes CONNACK, SUBACK, PINGRESP, and QoS 1 PUBLISH with packetId', () => {
    const decoder = new MqttPacketDecoder();
    const connack = Uint8Array.from([0x20, 0x02, 0x00, 0x00]);
    const suback = Uint8Array.from([0x90, 0x03, 0x00, 0x07, 0x00]);
    const pingresp = Uint8Array.from([0xd0, 0x00]);
    // QoS 1 PUBLISH (header 0x32), topic "a/b" (len 3), packetId 0x0009, payload "hi"
    const qos1Publish = Uint8Array.from([
      0x32,
      2 + 3 + 2 + 2,
      0x00,
      0x03,
      0x61,
      0x2f,
      0x62,
      0x00,
      0x09,
      0x68,
      0x69,
    ]);

    const combined = concatBytes(connack, suback, pingresp, qos1Publish);
    expect(decoder.push(combined)).toEqual([
      { type: 'connack', returnCode: 0 },
      { type: 'suback', packetId: 7 },
      { type: 'pingresp' },
      { type: 'publish', topic: 'a/b', payload: 'hi' },
    ]);
  });

  it('reassembles packets fragmented down to 1-byte chunks', () => {
    const decoder = new MqttPacketDecoder();
    const pkt1 = encodeMqttPublish('stremio-enhanced/wp/v1/x', 'hello-world');
    const pkt2 = encodeMqttPublish('stremio-enhanced/wp/v1/x', 'x'.repeat(200));
    const stream = concatBytes(pkt1, pkt2);

    const received = [];
    for (let i = 0; i < stream.length; i++) {
      received.push(...decoder.push(stream.subarray(i, i + 1)));
    }
    expect(received).toEqual([
      { type: 'publish', topic: 'stremio-enhanced/wp/v1/x', payload: 'hello-world' },
      { type: 'publish', topic: 'stremio-enhanced/wp/v1/x', payload: 'x'.repeat(200) },
    ]);
  });
});

/**
 * Minimal in-memory MQTT broker over a fake WebSocket to verify two WatchPartyService
 * instances discover each other, exchange E2EE chat, and sync playback without hitting the network.
 */
class InMemoryMqttHub {
  readonly clients = new Set<FakeMqttWebSocket>();
  readonly subscriptions = new Map<string, Set<FakeMqttWebSocket>>();

  subscribe(topic: string, ws: FakeMqttWebSocket): void {
    let set = this.subscriptions.get(topic);
    if (!set) {
      set = new Set();
      this.subscriptions.set(topic, set);
    }
    set.add(ws);
  }

  unsubscribeAll(ws: FakeMqttWebSocket): void {
    this.clients.delete(ws);
    for (const set of this.subscriptions.values()) {
      set.delete(ws);
    }
  }

  broadcast(topic: string, payload: string): void {
    const frame = encodeMqttPublish(topic, payload);
    const subs = this.subscriptions.get(topic);
    if (!subs) return;
    for (const client of subs) {
      client.deliverServerBytes(frame);
    }
  }
}

class FakeMqttWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeMqttWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  private readonly decoder = new MqttPacketDecoder();

  constructor(
    private readonly hub: InMemoryMqttHub,
    public readonly url: string,
    public readonly protocol?: string,
  ) {
    super();
    this.hub.clients.add(this);
    queueMicrotask(() => {
      if (this.readyState !== FakeMqttWebSocket.CONNECTING) return;
      this.readyState = FakeMqttWebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data: Uint8Array | ArrayBuffer): void {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length < 2) return;
    const packetType = (bytes[0] >>> 4) & 0x0f;

    if (packetType === 1) {
      // CONNECT -> CONNACK(0)
      this.deliverServerBytes(Uint8Array.from([0x20, 0x02, 0x00, 0x00]));
      return;
    }
    if (packetType === 8) {
      // SUBSCRIBE -> parse packetId & topic, send SUBACK
      let offset = 1;
      while ((bytes[offset] & 0x80) !== 0) offset++;
      offset++; // move past last remaining length byte
      const packetId = (bytes[offset] << 8) | bytes[offset + 1];
      const topicLen = (bytes[offset + 2] << 8) | bytes[offset + 3];
      const topic = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 4 + topicLen));
      this.hub.subscribe(topic, this);
      this.deliverServerBytes(
        Uint8Array.from([0x90, 0x03, (packetId >>> 8) & 0xff, packetId & 0xff, 0x00]),
      );
      return;
    }
    if (packetType === 3) {
      // PUBLISH -> decode & broadcast to all subscribers of topic
      const pkts = this.decoder.push(bytes);
      for (const pkt of pkts) {
        if (pkt.type === 'publish') {
          this.hub.broadcast(pkt.topic, pkt.payload);
        }
      }
      return;
    }
    if (packetType === 12) {
      // PINGREQ -> PINGRESP
      this.deliverServerBytes(Uint8Array.from([0xd0, 0x00]));
      return;
    }
    if (packetType === 14) {
      // DISCONNECT
      this.close();
    }
  }

  deliverServerBytes(bytes: Uint8Array): void {
    if (this.readyState !== FakeMqttWebSocket.OPEN) return;
    const copy = new Uint8Array(bytes).buffer;
    this.dispatchEvent(new MessageEvent('message', { data: copy }));
  }

  close(): void {
    if (this.readyState === FakeMqttWebSocket.CLOSED) return;
    this.readyState = FakeMqttWebSocket.CLOSED;
    this.hub.unsubscribeAll(this);
    this.dispatchEvent(new Event('close'));
  }
}

describe('WatchPartyService over MQTT-over-WSS', () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const services: WatchPartyService[] = [];

  afterEach(async () => {
    for (const svc of services.splice(0)) {
      await svc.leaveRoom();
      svc.dispose();
    }
    globalThis.WebSocket = OriginalWebSocket;
  });

  it('discovers both Host and Guest, syncs encrypted chat, and relays playback actions', async () => {
    const hub = new InMemoryMqttHub();
    globalThis.WebSocket = class extends FakeMqttWebSocket {
      constructor(url: string | URL, protocol?: string | string[]) {
        super(hub, String(url), Array.isArray(protocol) ? protocol[0] : protocol);
      }
    } as unknown as typeof WebSocket;

    let hostState: WatchPartyState | null = null;
    let guestState: WatchPartyState | null = null;
    const guestActions: WatchPartyRemoteAction[] = [];

    const host = new WatchPartyService({
      onStateChanged: (s) => {
        hostState = s;
      },
      onRemoteAction: () => {},
    });
    const guest = new WatchPartyService({
      onStateChanged: (s) => {
        guestState = s;
      },
      onRemoteAction: (a) => {
        guestActions.push(a);
      },
    });
    services.push(host, guest);

    const created = await host.createRoom({ nickname: 'Ray', hostOnlyControl: true });
    expect(created.status).toBe('connected');
    expect(created.roomCode).toBeTruthy();

    const joined = await guest.joinRoom({ code: created.roomCode!, nickname: 'rr' });
    expect(joined.status).toBe('connected');

    // Allow microtasks to flush hello -> heartbeat mutual discovery
    await new Promise((r) => setTimeout(r, 20));

    expect(hostState!.members.map((m) => m.nickname)).toEqual(['Ray', 'rr']);
    expect(guestState!.members.map((m) => m.nickname)).toEqual(['Ray', 'rr']);

    await guest.sendChat('hello from guest');
    await host.sendChat('hello from host');
    await new Promise((r) => setTimeout(r, 20));

    expect(hostState!.chat.some((c) => c.nickname === 'rr' && c.text === 'hello from guest')).toBe(true);
    expect(guestState!.chat.some((c) => c.nickname === 'Ray' && c.text === 'hello from host')).toBe(true);

    await host.publishPlaybackState({
      inPlayer: true,
      imdbId: 'tt0903747',
      type: 'series',
      videoId: 'tt0903747:1:1',
      title: 'Breaking Bad S1E1',
      timeSec: 120,
      paused: false,
      force: true,
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(
      guestActions.some((a) => a.kind === 'navigate' && a.imdbId === 'tt0903747' && a.videoId === 'tt0903747:1:1'),
    ).toBe(true);
  });
});
