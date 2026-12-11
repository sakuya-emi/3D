/**
 * Serverless WebRTC DataChannel transport powered by PeerJS public signaling.
 * Once ICE handshake completes, pose updates flow directly P2P over DataChannel.
 *
 * Protocol:
 *   Display Peer ID: `sw3d-d-${roomId}`
 *   Camera -> Display:
 *     { t: 'hello', v: 1, mset }
 *     { t: 'calib', x, y, z, ts }
 *     { t: 'p', x, y, z, m, n, c, rtt, ts }
 *     { t: 'ping', id, ts }
 *   Display -> Camera:
 *     { t: 'cfg', w, h, ms, mg, mset, qr }
 *     { t: 'pong', id, ts }
 */

import Peer from 'peerjs';

const PEER_PREFIX = 'sw3d-d-';

const PEER_OPTIONS = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  },
};

export function roomIdToPeerId(roomId) {
  return `${PEER_PREFIX}${String(roomId || '').trim().toLowerCase()}`;
}

/**
 * Display-side P2P Host: listens on `sw3d-d-${roomId}` for a Camera peer.
 */
export class DisplayPeerHost {
  constructor(roomId, callbacks = {}) {
    this.roomId = roomId;
    this.peerId = roomIdToPeerId(roomId);
    this.callbacks = callbacks;
    this.peer = null;
    this.conn = null;
    this.destroyed = false;
    this.lastConfig = null;
    this.rttMs = null;
    this._pingTimer = null;
    this._pingSeq = 0;
  }

  start() {
    this._setStatus('initializing');
    this.peer = new Peer(this.peerId, PEER_OPTIONS);

    this.peer.on('open', (id) => {
      if (this.destroyed) return;
      this._setStatus('waiting', { peerId: id });
    });

    this.peer.on('connection', (conn) => {
      if (this.destroyed) return;
      // Replace any stale connection so re-pairing is seamless
      if (this.conn && this.conn !== conn) {
        try {
          this.conn.close();
        } catch {
          // ignore
        }
      }
      this.conn = conn;
      this._wireConnection(conn);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      this._setStatus('reconnecting');
      setTimeout(() => {
        if (!this.destroyed && this.peer && !this.peer.destroyed) {
          try {
            this.peer.reconnect();
          } catch {
            // ignore
          }
        }
      }, 1500);
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      this.callbacks.onError?.(err);
      if (err?.type === 'unavailable-id') {
        this._setStatus('error', { message: 'Room ID conflict' });
      }
    });
  }

  _wireConnection(conn) {
    conn.on('open', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._setStatus('connected');
      if (this.lastConfig) {
        this.sendConfig(this.lastConfig);
      }
      this._startPingLoop();
    });

    conn.on('data', (msg) => {
      if (this.destroyed || !msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') {
        this._safeSend({ t: 'pong', id: msg.id, ts: msg.ts });
        return;
      }
      if (msg.t === 'pong') {
        if (typeof msg.ts === 'number') {
          this.rttMs = Math.max(0, performance.now() - msg.ts);
          this.callbacks.onRtt?.(this.rttMs);
        }
        return;
      }
      if (msg.t === 'hello') {
        if (this.lastConfig) {
          this.sendConfig(this.lastConfig);
        }
        this.callbacks.onHello?.(msg);
        return;
      }
      if (msg.t === 'calib') {
        this.callbacks.onCalibration?.(msg);
        return;
      }
      if (msg.t === 'p') {
        if (typeof msg.rtt === 'number') {
          this.rttMs = msg.rtt;
          this.callbacks.onRtt?.(this.rttMs);
        }
        this.callbacks.onPose?.(msg);
      }
    });

    conn.on('close', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._stopPingLoop();
      this.conn = null;
      this._setStatus('waiting');
    });

    conn.on('error', (err) => {
      this.callbacks.onError?.(err);
    });
  }

  sendConfig(cfg) {
    this.lastConfig = cfg;
    this._safeSend({
      t: 'cfg',
      w: cfg.widthMm,
      h: cfg.heightMm,
      ms: cfg.markerSizeMm,
      mg: cfg.markerMarginMm,
      mset: cfg.mset,
      qr: cfg.qrSizeMm,
    });
  }

  _startPingLoop() {
    this._stopPingLoop();
    this._pingTimer = setInterval(() => {
      if (this.conn?.open) {
        this._safeSend({ t: 'ping', id: ++this._pingSeq, ts: performance.now() });
      }
    }, 1000);
  }

  _stopPingLoop() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _safeSend(payload) {
    if (this.conn && this.conn.open) {
      try {
        this.conn.send(payload);
      } catch {
        // Ignore transient backpressure errors
      }
    }
  }

  _setStatus(status, meta) {
    this.callbacks.onStatus?.(status, meta);
  }

  destroy() {
    this.destroyed = true;
    this._stopPingLoop();
    try {
      this.conn?.close();
    } catch {
      // ignore
    }
    try {
      this.peer?.destroy();
    } catch {
      // ignore
    }
    this.conn = null;
    this.peer = null;
  }
}

/**
 * Camera-side P2P Client: connects directly to Display's `sw3d-d-${roomId}`.
 * Uses unordered, unreliable DataChannel (`reliable: false`) to prevent
 * head-of-line blocking on real-time 30–60Hz pose telemetry.
 */
export class CameraPeerClient {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.peer = null;
    this.conn = null;
    this.roomId = null;
    this.mset = null;
    this.destroyed = false;
    this.rttMs = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._pingSeq = 0;
    this._pendingCalib = null;
  }

  connect(roomId, mset) {
    this.roomId = String(roomId || '').trim().toLowerCase();
    this.mset = Number(mset) || 0;
    this.destroyed = false;
    this._clearTimers();

    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      this.conn = null;
    }

    this._setStatus('connecting');

    if (this.peer && !this.peer.destroyed && this.peer.open) {
      this._openDataChannel();
      return;
    }

    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // ignore
      }
    }

    this.peer = new Peer(PEER_OPTIONS);
    this.peer.on('open', () => {
      if (this.destroyed) return;
      this._openDataChannel();
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      this.callbacks.onError?.(err);
      this._scheduleReconnect();
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      this._scheduleReconnect();
    });
  }

  _openDataChannel() {
    if (!this.peer || this.peer.destroyed || !this.roomId) return;
    const destId = roomIdToPeerId(this.roomId);
    const conn = this.peer.connect(destId, {
      label: 'spatial-pose',
      serialization: 'json',
      reliable: false,
    });
    this.conn = conn;

    conn.on('open', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._setStatus('connected');
      this._safeSend({ t: 'hello', v: 1, mset: this.mset });
      if (this._pendingCalib) {
        this._safeSend(this._pendingCalib);
        this._pendingCalib = null;
      }
      this._startPingLoop();
    });

    conn.on('data', (msg) => {
      if (this.destroyed || !msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') {
        this._safeSend({ t: 'pong', id: msg.id, ts: msg.ts });
        return;
      }
      if (msg.t === 'pong') {
        if (typeof msg.ts === 'number') {
          this.rttMs = Math.max(0, performance.now() - msg.ts);
          this.callbacks.onRtt?.(this.rttMs);
        }
        return;
      }
      if (msg.t === 'cfg') {
        this.callbacks.onConfig?.({
          widthMm: msg.w,
          heightMm: msg.h,
          markerSizeMm: msg.ms,
          markerMarginMm: msg.mg,
          mset: msg.mset,
          qrSizeMm: msg.qr,
        });
      }
    });

    conn.on('close', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._stopPingLoop();
      this._setStatus('reconnecting');
      this._scheduleReconnect();
    });

    conn.on('error', (err) => {
      if (this.destroyed) return;
      this.callbacks.onError?.(err);
    });
  }

  sendCalibration(pose) {
    const packet = {
      t: 'calib',
      x: Math.round(pose.x * 10) / 10,
      y: Math.round(pose.y * 10) / 10,
      z: Math.round(pose.z * 10) / 10,
      ts: Date.now(),
    };
    if (this.conn?.open) {
      this._safeSend(packet);
    } else {
      this._pendingCalib = packet;
    }
  }

  sendPose({ x, y, z, mode, markerCount, confidence }) {
    if (!this.conn?.open) return;
    // Avoid saturating RTCDataChannel send buffer on slow networks
    const dc = this.conn.dataChannel;
    if (dc && dc.bufferedAmount > 8192) return;

    this._safeSend({
      t: 'p',
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      z: Math.round(z * 10) / 10,
      m: mode,
      n: markerCount,
      c: Math.round((confidence ?? 1) * 100) / 100,
      rtt: this.rttMs !== null ? Math.round(this.rttMs) : undefined,
      ts: Date.now(),
    });
  }

  _startPingLoop() {
    this._stopPingLoop();
    this._pingTimer = setInterval(() => {
      if (this.conn?.open) {
        this._safeSend({ t: 'ping', id: ++this._pingSeq, ts: performance.now() });
      }
    }, 1000);
  }

  _stopPingLoop() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.destroyed || !this.roomId || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.destroyed && (!this.conn || !this.conn.open)) {
        this.connect(this.roomId, this.mset);
      }
    }, 2200);
  }

  _clearTimers() {
    this._stopPingLoop();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _safeSend(payload) {
    if (this.conn && this.conn.open) {
      try {
        this.conn.send(payload);
      } catch {
        // ignore
      }
    }
  }

  _setStatus(status, meta) {
    this.callbacks.onStatus?.(status, meta);
  }

  destroy() {
    this.destroyed = true;
    this._clearTimers();
    try {
      this.conn?.close();
    } catch {
      // ignore
    }
    try {
      this.peer?.destroy();
    } catch {
      // ignore
    }
    this.conn = null;
    this.peer = null;
  }
}
