/**
 * Zero-dependency MQTT 3.1.1 over WSS (TLS WebSocket) relay client.
 * Provides instant (< 500ms) serverless fallback whenever direct WebRTC P2P UDP
 * is blocked by Symmetric NAT (4G/5G carrier CGNAT) or campus/corporate Wi-Fi firewalls.
 *
 * Uses QoS 0 ephemeral JSON messages scoped strictly to session-unique topics:
 *   sw3d/v1/<roomId>/c2d  (Camera -> Display)
 *   sw3d/v1/<roomId>/d2c  (Display -> Camera)
 */

const BROKER_URLS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class WssRelayChannel {
  constructor({ roomId, role, onReady, onMessage, onClose } = {}) {
    this.roomId = String(roomId || '').trim().toLowerCase();
    this.role = role; // 'display' | 'camera'
    this.onReady = onReady || (() => {});
    this.onMessage = onMessage || (() => {});
    this.onClose = onClose || (() => {});

    this.subTopic =
      role === 'display'
        ? `sw3d/v1/${this.roomId}/c2d`
        : `sw3d/v1/${this.roomId}/d2c`;
    this.pubTopic =
      role === 'display'
        ? `sw3d/v1/${this.roomId}/d2c`
        : `sw3d/v1/${this.roomId}/c2d`;

    this.ws = null;
    this.ready = false;
    this.destroyed = false;
    this.brokerIndex = 0;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._connectTimeout = null;
    this._rxBuf = new Uint8Array(0);
    this._packetId = 1;
  }

  start() {
    if (this.destroyed || !this.roomId) return;
    this._openSocket();
  }

  _openSocket() {
    if (this.destroyed) return;
    this._cleanupSocket();

    const url = BROKER_URLS[this.brokerIndex % BROKER_URLS.length];
    this.brokerIndex++;

    try {
      const ws = new WebSocket(url, 'mqtt');
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      this._connectTimeout = setTimeout(() => {
        if (!this.ready && this.ws === ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, 4500);

      ws.onopen = () => {
        if (this.destroyed || this.ws !== ws) return;
        const cid = `sw3d_${this.role[0]}_${Math.random().toString(36).slice(2, 10)}`;
        ws.send(encodeConnect(cid));
      };

      ws.onmessage = (ev) => {
        if (this.destroyed || this.ws !== ws) return;
        const chunk = new Uint8Array(ev.data);
        this._appendRx(chunk);
        this._drainPackets();
      };

      ws.onerror = () => {
        // onclose will trigger failover reconnect
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        const wasReady = this.ready;
        this._cleanupSocket();
        if (wasReady) this.onClose();
        if (!this.destroyed) {
          this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            this._openSocket();
          }, 1500);
        }
      };
    } catch {
      if (!this.destroyed) {
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          this._openSocket();
        }, 2000);
      }
    }
  }

  send(payload) {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.ws.bufferedAmount > 16384) return false;
    try {
      const json = JSON.stringify(payload);
      this.ws.send(encodePublish(this.pubTopic, json));
      return true;
    } catch {
      return false;
    }
  }

  _appendRx(chunk) {
    if (this._rxBuf.length === 0) {
      this._rxBuf = chunk;
      return;
    }
    const merged = new Uint8Array(this._rxBuf.length + chunk.length);
    merged.set(this._rxBuf, 0);
    merged.set(chunk, this._rxBuf.length);
    this._rxBuf = merged;
  }

  _drainPackets() {
    while (this._rxBuf.length >= 2) {
      const header = this._rxBuf[0];
      const pktType = header >> 4;

      // Decode MQTT variable-byte remaining length
      let multiplier = 1;
      let remLen = 0;
      let offset = 1;
      let completeLen = false;
      while (offset < this._rxBuf.length) {
        const b = this._rxBuf[offset++];
        remLen += (b & 127) * multiplier;
        if ((b & 128) === 0) {
          completeLen = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          this._rxBuf = new Uint8Array(0);
          return;
        }
      }
      if (!completeLen) return;
      if (this._rxBuf.length < offset + remLen) return;

      const body = this._rxBuf.subarray(offset, offset + remLen);
      this._rxBuf = this._rxBuf.subarray(offset + remLen);

      if (pktType === 2) {
        // CONNACK
        if (body.length >= 2 && body[1] === 0) {
          clearTimeout(this._connectTimeout);
          this._connectTimeout = null;
          // Subscribe to incoming session topic
          this.ws?.send(encodeSubscribe(this._packetId++, this.subTopic));
          this._startPing();
        }
      } else if (pktType === 9) {
        // SUBACK -> channel is fully ready!
        if (!this.ready) {
          this.ready = true;
          this.onReady();
        }
      } else if (pktType === 3) {
        // PUBLISH
        const qos = (header >> 1) & 0x03;
        if (body.length < 2) continue;
        const topicLen = (body[0] << 8) | body[1];
        let payloadStart = 2 + topicLen;
        if (qos > 0) payloadStart += 2; // skip packetId if broker sends QoS>0
        if (payloadStart > body.length) continue;
        const payloadBytes = body.subarray(payloadStart);
        try {
          const parsed = JSON.parse(decoder.decode(payloadBytes));
          this.onMessage(parsed);
        } catch {
          // ignore malformed messages
        }
      }
    }
  }

  _startPing() {
    clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
        } catch {
          // ignore
        }
      }
    }, 25000);
  }

  _cleanupSocket() {
    this.ready = false;
    clearTimeout(this._connectTimeout);
    this._connectTimeout = null;
    clearInterval(this._pingTimer);
    this._pingTimer = null;
    this._rxBuf = new Uint8Array(0);
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._cleanupSocket();
  }
}

function encodeLength(len) {
  const out = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function encodeUtf8(str) {
  const bytes = encoder.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function encodeConnect(clientId) {
  const varHeader = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // "MQTT"
    0x04,                               // Protocol level 4 (MQTT 3.1.1)
    0x02,                               // Clean session
    0x00, 0x3c,                         // Keep alive 60s
  ]);
  const payload = encodeUtf8(clientId);
  const remLen = encodeLength(varHeader.length + payload.length);
  const pkt = new Uint8Array(1 + remLen.length + varHeader.length + payload.length);
  pkt[0] = 0x10;
  pkt.set(remLen, 1);
  pkt.set(varHeader, 1 + remLen.length);
  pkt.set(payload, 1 + remLen.length + varHeader.length);
  return pkt;
}

function encodeSubscribe(packetId, topic) {
  const topicBytes = encodeUtf8(topic);
  const remLen = encodeLength(2 + topicBytes.length + 1);
  const pkt = new Uint8Array(1 + remLen.length + 2 + topicBytes.length + 1);
  let p = 0;
  pkt[p++] = 0x82;
  for (const b of remLen) pkt[p++] = b;
  pkt[p++] = (packetId >> 8) & 0xff;
  pkt[p++] = packetId & 0xff;
  pkt.set(topicBytes, p);
  p += topicBytes.length;
  pkt[p] = 0x00; // QoS 0
  return pkt;
}

function encodePublish(topic, text) {
  const topicBytes = encodeUtf8(topic);
  const payloadBytes = encoder.encode(text);
  const remLen = encodeLength(topicBytes.length + payloadBytes.length);
  const pkt = new Uint8Array(1 + remLen.length + topicBytes.length + payloadBytes.length);
  let p = 0;
  pkt[p++] = 0x30; // PUBLISH QoS 0
  for (const b of remLen) pkt[p++] = b;
  pkt.set(topicBytes, p);
  p += topicBytes.length;
  pkt.set(payloadBytes, p);
  return pkt;
}
