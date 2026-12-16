/**
 * Minimal, zero-dependency MQTT 3.1.1 binary packet encoder and streaming decoder
 * for WebSocket (`wss://.../mqtt`) pub-sub transport.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type MqttIncomingPacket =
  | { type: 'connack'; returnCode: number }
  | { type: 'suback'; packetId: number }
  | { type: 'publish'; topic: string; payload: string }
  | { type: 'pingresp' }
  | { type: 'other'; packetType: number };

export function encodeRemainingLength(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 268_435_455) {
    throw new Error(`Invalid MQTT remaining length: ${length}`);
  }
  const bytes: number[] = [];
  let x = length;
  do {
    let encodedByte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encodedByte |= 0x80;
    bytes.push(encodedByte);
  } while (x > 0);
  return Uint8Array.from(bytes);
}

function encodeUtf8String(value: string): Uint8Array {
  const bytes = textEncoder.encode(value);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >>> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function buildPacket(headerByte: number, bodyParts: Uint8Array[]): Uint8Array {
  const body = concatBytes(bodyParts);
  const remLen = encodeRemainingLength(body.length);
  const out = new Uint8Array(1 + remLen.length + body.length);
  out[0] = headerByte;
  out.set(remLen, 1);
  out.set(body, 1 + remLen.length);
  return out;
}

/**
 * MQTT 3.1.1 CONNECT packet (Clean Session = 1, QoS 0).
 */
export function encodeMqttConnect(clientId: string, keepAliveSec = 30): Uint8Array {
  const protocolName = encodeUtf8String('MQTT');
  const protocolLevel = Uint8Array.from([0x04]); // MQTT 3.1.1
  const connectFlags = Uint8Array.from([0x02]); // Clean Session
  const keepAlive = Uint8Array.from([(keepAliveSec >>> 8) & 0xff, keepAliveSec & 0xff]);
  const clientIdBytes = encodeUtf8String(clientId.slice(0, 23));
  return buildPacket(0x10, [protocolName, protocolLevel, connectFlags, keepAlive, clientIdBytes]);
}

/**
 * MQTT 3.1.1 SUBSCRIBE packet (single topic filter, QoS 0).
 */
export function encodeMqttSubscribe(packetId: number, topic: string): Uint8Array {
  const idBytes = Uint8Array.from([(packetId >>> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8String(topic);
  const qosByte = Uint8Array.from([0x00]);
  return buildPacket(0x82, [idBytes, topicBytes, qosByte]);
}

/**
 * MQTT 3.1.1 PUBLISH packet (QoS 0, non-retained).
 */
export function encodeMqttPublish(topic: string, payload: string): Uint8Array {
  const topicBytes = encodeUtf8String(topic);
  const payloadBytes = textEncoder.encode(payload);
  return buildPacket(0x30, [topicBytes, payloadBytes]);
}

export function encodeMqttPingReq(): Uint8Array {
  return Uint8Array.from([0xc0, 0x00]);
}

export function encodeMqttDisconnect(): Uint8Array {
  return Uint8Array.from([0xe0, 0x00]);
}

/**
 * Streaming MQTT 3.1.1 packet decoder (handles coalesced or fragmented WebSocket binary frames).
 */
export class MqttPacketDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  reset(): void {
    this.buffer = new Uint8Array(0);
  }

  push(chunk: Uint8Array): MqttIncomingPacket[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? new Uint8Array(chunk) : concatBytes([this.buffer, chunk]);

    const packets: MqttIncomingPacket[] = [];

    while (this.buffer.length >= 2) {
      const headerByte = this.buffer[0];
      const packetType = (headerByte >>> 4) & 0x0f;

      // Decode variable-length Remaining Length field
      let multiplier = 1;
      let remainingLength = 0;
      let lenBytes = 0;
      let completeLen = false;

      for (let i = 1; i < this.buffer.length && i <= 4; i++) {
        const encoded = this.buffer[i];
        remainingLength += (encoded & 0x7f) * multiplier;
        lenBytes++;
        if ((encoded & 0x80) === 0) {
          completeLen = true;
          break;
        }
        multiplier *= 128;
      }

      if (!completeLen) {
        // Need more bytes (or malformed >4 byte length)
        if (lenBytes >= 4) {
          this.buffer = new Uint8Array(0);
        }
        break;
      }

      const packetTotalLen = 1 + lenBytes + remainingLength;
      if (this.buffer.length < packetTotalLen) {
        break;
      }

      const body = this.buffer.subarray(1 + lenBytes, packetTotalLen);
      this.buffer = this.buffer.subarray(packetTotalLen);

      if (packetType === 2 && body.length >= 2) {
        // CONNACK
        packets.push({ type: 'connack', returnCode: body[1] });
      } else if (packetType === 9 && body.length >= 2) {
        // SUBACK
        packets.push({ type: 'suback', packetId: (body[0] << 8) | body[1] });
      } else if (packetType === 13) {
        // PINGRESP
        packets.push({ type: 'pingresp' });
      } else if (packetType === 3 && body.length >= 2) {
        // PUBLISH
        const qos = (headerByte >>> 1) & 0x03;
        const topicLen = (body[0] << 8) | body[1];
        let pos = 2 + topicLen;
        if (pos <= body.length) {
          const topic = textDecoder.decode(body.subarray(2, pos));
          if (qos > 0) {
            pos += 2; // Skip Packet Identifier for QoS 1/2
          }
          const payload = pos <= body.length ? textDecoder.decode(body.subarray(pos)) : '';
          packets.push({ type: 'publish', topic, payload });
        }
      } else {
        packets.push({ type: 'other', packetType });
      }
    }

    return packets;
  }
}
