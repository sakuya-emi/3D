/**
 * Serverless WebRTC DataChannel transport powered by PeerJS public signaling.
 * Hardened for real-world dual-smartphone syncing (iOS Safari + Android Chrome):
 * - Automatic handshake timeout & retry (alternating unreliable low-latency -> reliable fallback)
 * - Guaranteed hello <-> cfg sync loop so Display physical dimensions & markerSet always arrive
 * - Resilient signaling reconnection and clear human-readable status/error reporting
 */

import Peer from 'peerjs';

const PEER_PREFIX = 'sw3d-d-';

const PEER_OPTIONS = {
  debug: 0,
  config: {
    iceCandidatePoolSize: 4,
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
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
    this._reconnectTimer = null;
    this._pingSeq = 0;
  }

  start() {
    this._clearTimers();
    this._setStatus('initializing');
    this.peer = new Peer(this.peerId, PEER_OPTIONS);

    this.peer.on('open', (id) => {
      if (this.destroyed) return;
      this._setStatus(this.conn?.open ? 'connected' : 'waiting', { peerId: id });
    });

    this.peer.on('connection', (conn) => {
      if (this.destroyed) return;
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
      if (!this.conn?.open) {
        this._setStatus('reconnecting');
      }
      this._scheduleSignalingReconnect();
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      this.callbacks.onError?.(err);
      if (err?.type === 'unavailable-id') {
        this._setStatus('error', { message: 'Room ID重複' });
      } else if (
        err?.type === 'network' ||
        err?.type === 'server-error' ||
        err?.type === 'socket-error' ||
        err?.type === 'socket-closed'
      ) {
        this._scheduleSignalingReconnect();
      }
    });
  }

  _scheduleSignalingReconnect() {
    if (this.destroyed || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this.destroyed || !this.peer || this.peer.destroyed) return;
      if (this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          // ignore
        }
      }
    }, 1800);
  }

  _wireConnection(conn) {
    const onOpen = () => {
      if (this.destroyed || this.conn !== conn) return;
      this._setStatus('connected');
      if (this.lastConfig) {
        this.sendConfig(this.lastConfig);
        // Send a second config burst 300ms later to guard against initial unordered packet loss
        setTimeout(() => {
          if (!this.destroyed && this.conn === conn && conn.open && this.lastConfig) {
            this.sendConfig(this.lastConfig);
          }
        }, 300);
      }
      this._startPingLoop();
    };

    if (conn.open) {
      onOpen();
    } else {
      conn.on('open', onOpen);
    }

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
        // Ignore transient backpressure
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

/**
 * Camera-side P2P Client: connects directly to Display's `sw3d-d-${roomId}`.
 * Automatically retries stalled ICE handshakes and falls back from unordered
 * to reliable DataChannel if a network/browser blocks unordered negotiation.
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
    this.attemptCount = 0;
    this.receivedConfig = false;
    this._pingTimer = null;
    this._helloTimer = null;
    this._openTimeoutTimer = null;
    this._reconnectTimer = null;
    this._pingSeq = 0;
    this._pendingCalib = null;
  }

  connect(roomId, mset = 0) {
    this.roomId = String(roomId || '').trim().toLowerCase();
    this.mset = Number(mset) || 0;
    this.destroyed = false;
    this.receivedConfig = false;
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
      if (err?.type === 'peer-unavailable') {
        this._setStatus('peer_unavailable', { roomId: this.roomId });
      }
      this._scheduleReconnect(2500);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      if (!this.conn?.open) {
        this._scheduleReconnect(2000);
      }
    });
  }

  _openDataChannel() {
    if (!this.peer || this.peer.destroyed || !this.roomId) return;
    this._clearOpenTimeout();

    const destId = roomIdToPeerId(this.roomId);
    // Attempt 0: low-latency unordered; alternate to reliable on retry for maximum compatibility
    const useReliable = this.attemptCount % 2 === 1;
    this.attemptCount++;

    const conn = this.peer.connect(destId, {
      label: 'spatial-pose',
      serialization: 'json',
      reliable: useReliable,
    });
    this.conn = conn;

    // Guard against stalled ICE handshakes (PeerJS may stay silent if ICE stalls on mobile)
    this._openTimeoutTimer = setTimeout(() => {
      if (this.destroyed || this.conn !== conn || conn.open) return;
      try {
        conn.close();
      } catch {
        // ignore
      }
      this._setStatus('reconnecting');
      this._scheduleReconnect(800);
    }, 5000);

    conn.on('open', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._clearOpenTimeout();
      this.attemptCount = 0;
      this._setStatus('connected');
      this._sendHelloAndCalib();
      this._startHelloRetryUntilConfig();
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
        this.receivedConfig = true;
        this._stopHelloRetry();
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
      this._clearOpenTimeout();
      this._stopPingLoop();
      this._stopHelloRetry();
      this._setStatus('reconnecting');
      this._scheduleReconnect(1800);
    });

    conn.on('error', (err) => {
      if (this.destroyed) return;
      this.callbacks.onError?.(err);
    });
  }

  _sendHelloAndCalib() {
    this._safeSend({ t: 'hello', v: 1, mset: this.mset });
    if (this._pendingCalib) {
      this._safeSend(this._pendingCalib);
      this._pendingCalib = null;
    }
  }

  _startHelloRetryUntilConfig() {
    this._stopHelloRetry();
    this._helloTimer = setInterval(() => {
      if (this.destroyed || this.receivedConfig || !this.conn?.open) {
        this._stopHelloRetry();
        return;
      }
      this._safeSend({ t: 'hello', v: 1, mset: this.mset });
    }, 1200);
  }

  _stopHelloRetry() {
    if (this._helloTimer) {
      clearInterval(this._helloTimer);
      this._helloTimer = null;
    }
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

  _clearOpenTimeout() {
    if (this._openTimeoutTimer) {
      clearTimeout(this._openTimeoutTimer);
      this._openTimeoutTimer = null;
    }
  }

  _scheduleReconnect(delayMs = 2000) {
    if (this.destroyed || !this.roomId || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.destroyed && (!this.conn || !this.conn.open)) {
        if (this.peer && !this.peer.destroyed && this.peer.open) {
          this._openDataChannel();
        } else {
          this.connect(this.roomId, this.mset);
        }
      }
    }, delayMs);
  }

  _clearTimers() {
    this._stopPingLoop();
    this._stopHelloRetry();
    this._clearOpenTimeout();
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
