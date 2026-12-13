/**
 * Dual-Transport Serverless Sync Engine:
 *   1. Primary (Ultra-low latency): PeerJS WebRTC DataChannel (direct P2P)
 *   2. Instant Universal Fallback: MQTT-over-WSS Relay (TLS Port 443/8084/8884)
 *
 * Why dual transport?
 *   - On open LAN Wi-Fi, WebRTC DataChannel establishes direct P2P (~5-15ms) and carries
 *     all 30-60Hz pose telemetry with zero relay traffic.
 *   - On mobile 4G/5G CGNAT (Symmetric NAT) or campus/corporate Wi-Fi where direct UDP P2P
 *     is blocked, the WSS Relay connects in < 500ms so Display switches out of QR mode
 *     immediately and pose tracking works seamlessly everywhere without any self-hosted server.
 */

import Peer from 'peerjs';
import { WssRelayChannel } from './wssRelay.js';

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
 * Display-side Host: listens on BOTH PeerJS WebRTC P2P and WSS Relay simultaneously.
 */
export class DisplayPeerHost {
  constructor(roomId, callbacks = {}) {
    this.roomId = String(roomId || '').trim().toLowerCase();
    this.peerId = roomIdToPeerId(this.roomId);
    this.callbacks = callbacks;
    this.peer = null;
    this.conn = null;
    this.relay = null;
    this.destroyed = false;
    this.lastConfig = null;
    this.rttMs = null;

    this.p2pReady = false;
    this.relayReady = false;
    this.cameraConnected = false;
    this.transport = 'none'; // 'p2p' | 'wss' | 'none'
    this.lastCameraRxMs = 0;

    this._pingTimer = null;
    this._reconnectTimer = null;
    this._watchdogTimer = null;
    this._pingSeq = 0;
  }

  start() {
    this._clearTimers();
    this._setStatus('initializing');

    // 1. Start instant WSS Relay (connects in < 500ms through any firewall/NAT)
    this.relay = new WssRelayChannel({
      roomId: this.roomId,
      role: 'display',
      onReady: () => {
        if (this.destroyed) return;
        this.relayReady = true;
        if (!this.cameraConnected) {
          this._setStatus('waiting');
        }
      },
      onMessage: (msg) => {
        if (this.destroyed) return;
        this._handleIncoming(msg, 'wss');
      },
    });
    this.relay.start();

    // 2. Start PeerJS WebRTC P2P Host in parallel
    this.peer = new Peer(this.peerId, PEER_OPTIONS);

    this.peer.on('open', (id) => {
      if (this.destroyed) return;
      this.p2pReady = true;
      if (!this.cameraConnected) {
        this._setStatus('waiting', { peerId: id });
      }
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
      this._scheduleSignalingReconnect();
    });

    this.peer.on('error', (err) => {
      if (this.destroyed) return;
      // Do not break UI if WSS relay is already working cleanly
      if (!this.relayReady && !this.cameraConnected) {
        this.callbacks.onError?.(err);
      }
      if (
        err?.type === 'network' ||
        err?.type === 'server-error' ||
        err?.type === 'socket-error' ||
        err?.type === 'socket-closed'
      ) {
        this._scheduleSignalingReconnect();
      }
    });

    // Watchdog: if camera goes silent for > 8s with no P2P channel open, return to waiting
    this._watchdogTimer = setInterval(() => {
      if (this.destroyed || !this.cameraConnected) return;
      if (this.conn?.open) return;
      if (performance.now() - this.lastCameraRxMs > 9000) {
        this.cameraConnected = false;
        this.transport = 'none';
        this._stopPingLoop();
        this._setStatus('waiting');
      }
    }, 2500);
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
    }, 2000);
  }

  _wireConnection(conn) {
    const onOpen = () => {
      if (this.destroyed || this.conn !== conn) return;
      this._markConnected('p2p');
      if (this.lastConfig) {
        this.sendConfig(this.lastConfig);
      }
    };

    if (conn.open) {
      onOpen();
    } else {
      conn.on('open', onOpen);
    }

    conn.on('data', (msg) => {
      if (this.destroyed) return;
      this._handleIncoming(msg, 'p2p');
    });

    conn.on('close', () => {
      if (this.destroyed || this.conn !== conn) return;
      this.conn = null;
      if (this.relayReady && performance.now() - this.lastCameraRxMs < 5000) {
        this.transport = 'wss';
        this.callbacks.onTransport?.('wss');
      } else {
        this.cameraConnected = false;
        this.transport = 'none';
        this._stopPingLoop();
        this._setStatus('waiting');
      }
    });

    conn.on('error', () => {
      // Relay continues seamlessly if P2P errors
    });
  }

  _markConnected(via) {
    const wasConnected = this.cameraConnected;
    this.cameraConnected = true;
    this.lastCameraRxMs = performance.now();

    // Prefer 'p2p' whenever DataChannel is open
    const nextTransport = this.conn?.open ? 'p2p' : via;
    if (this.transport !== nextTransport) {
      this.transport = nextTransport;
      this.callbacks.onTransport?.(this.transport);
    }

    if (!wasConnected) {
      this._setStatus('connected', { transport: this.transport });
      this._startPingLoop();
    }
  }

  _handleIncoming(msg, via) {
    if (!msg || typeof msg !== 'object') return;
    this.lastCameraRxMs = performance.now();
    this._markConnected(via);

    if (msg.t === 'ping') {
      this._sendVia(via, { t: 'pong', id: msg.id, ts: msg.ts });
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
  }

  sendConfig(cfg) {
    this.lastConfig = cfg;
    const payload = {
      t: 'cfg',
      w: cfg.widthMm,
      h: cfg.heightMm,
      ms: cfg.markerSizeMm,
      mg: cfg.markerMarginMm,
      mset: cfg.mset,
      qr: cfg.qrSizeMm,
    };
    // Broadcast rare config updates over BOTH channels so Camera always receives immediately
    this._sendP2P(payload);
    this.relay?.send(payload);
  }

  _sendVia(via, payload) {
    if (via === 'p2p' && this.conn?.open) {
      this._sendP2P(payload);
    } else {
      this.relay?.send(payload);
    }
  }

  _sendP2P(payload) {
    if (this.conn && this.conn.open) {
      try {
        this.conn.send(payload);
      } catch {
        // ignore
      }
    }
  }

  _startPingLoop() {
    this._stopPingLoop();
    this._pingTimer = setInterval(() => {
      if (!this.cameraConnected) return;
      const pkt = { t: 'ping', id: ++this._pingSeq, ts: performance.now() };
      if (this.conn?.open) {
        this._sendP2P(pkt);
      } else {
        this.relay?.send(pkt);
      }
    }, 1200);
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
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _setStatus(status, meta) {
    this.callbacks.onStatus?.(status, meta);
  }

  destroy() {
    this.destroyed = true;
    this._clearTimers();
    this.relay?.destroy();
    this.relay = null;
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
 * Camera-side Client: connects immediately via WSS Relay AND upgrades to direct WebRTC P2P
 * DataChannel automatically whenever network NAT allows.
 */
export class CameraPeerClient {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.peer = null;
    this.conn = null;
    this.relay = null;
    this.roomId = null;
    this.mset = null;
    this.destroyed = false;
    this.rttMs = null;

    this.connected = false;
    this.transport = 'none'; // 'p2p' | 'wss' | 'none'
    this.attemptCount = 0;
    this.receivedConfig = false;
    this._lastRelayPoseMs = 0;

    this._pingTimer = null;
    this._helloTimer = null;
    this._openTimeoutTimer = null;
    this._reconnectTimer = null;
    this._pingSeq = 0;
    this._pendingCalib = null;
  }

  connect(roomId, mset = 0) {
    const cleanRoom = String(roomId || '').trim().toLowerCase();
    if (!cleanRoom) return;

    // Avoid tearing down an already active connection to the exact same room
    if (this.roomId === cleanRoom && this.connected && !this.destroyed) {
      this._sendHelloAndCalib();
      return;
    }

    this.roomId = cleanRoom;
    this.mset = Number(mset) || 0;
    this.destroyed = false;
    this.connected = false;
    this.transport = 'none';
    this.receivedConfig = false;
    this.attemptCount = 0;
    this._clearTimers();

    if (this.relay) {
      this.relay.destroy();
      this.relay = null;
    }
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      this.conn = null;
    }

    this._setStatus('connecting');

    // 1. Start instant WSS Relay first so Display switches out of QR mode in < 0.5s!
    this.relay = new WssRelayChannel({
      roomId: this.roomId,
      role: 'camera',
      onReady: () => {
        if (this.destroyed) return;
        this._sendHelloAndCalib();
        this._startHelloLoop();
      },
      onMessage: (msg) => {
        if (this.destroyed) return;
        this._handleIncoming(msg, 'wss');
      },
    });
    this.relay.start();

    // 2. Simultaneously negotiate direct WebRTC P2P DataChannel via PeerJS
    this._startPeerJs();
  }

  _startPeerJs() {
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

    this.peer.on('error', () => {
      if (this.destroyed) return;
      // Only retry P2P silently in background; WSS relay keeps sync alive!
      this._scheduleP2PRetry(4000);
    });

    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      if (!this.conn?.open) {
        this._scheduleP2PRetry(4000);
      }
    });
  }

  _openDataChannel() {
    if (!this.peer || this.peer.destroyed || !this.roomId) return;
    this._clearOpenTimeout();

    const destId = roomIdToPeerId(this.roomId);
    const useReliable = this.attemptCount % 2 === 1;
    this.attemptCount++;

    const conn = this.peer.connect(destId, {
      label: 'spatial-pose',
      serialization: 'json',
      reliable: useReliable,
    });
    this.conn = conn;

    // If P2P doesn't open within 5s (e.g. Symmetric NAT), retry once more with reliable:true then stay on WSS
    this._openTimeoutTimer = setTimeout(() => {
      if (this.destroyed || this.conn !== conn || conn.open) return;
      try {
        conn.close();
      } catch {
        // ignore
      }
      if (this.attemptCount < 3) {
        this._scheduleP2PRetry(1200);
      }
    }, 5000);

    conn.on('open', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._clearOpenTimeout();
      this._markConnected('p2p');
      this._sendHelloAndCalib();
    });

    conn.on('data', (msg) => {
      if (this.destroyed) return;
      this._handleIncoming(msg, 'p2p');
    });

    conn.on('close', () => {
      if (this.destroyed || this.conn !== conn) return;
      this._clearOpenTimeout();
      this.conn = null;
      if (this.relay?.ready) {
        this.transport = 'wss';
        this.callbacks.onTransport?.('wss');
      } else {
        this.connected = false;
        this._setStatus('reconnecting');
      }
    });

    conn.on('error', () => {
      // WSS relay stays active
    });
  }

  _markConnected(via) {
    const wasConnected = this.connected;
    this.connected = true;
    const nextTransport = this.conn?.open ? 'p2p' : via;
    if (this.transport !== nextTransport) {
      this.transport = nextTransport;
      this.callbacks.onTransport?.(this.transport);
    }
    if (!wasConnected) {
      this._setStatus('connected', { transport: this.transport });
      this._startPingLoop();
    }
  }

  _handleIncoming(msg, via) {
    if (!msg || typeof msg !== 'object') return;
    this._markConnected(via);

    if (msg.t === 'ping') {
      const pong = { t: 'pong', id: msg.id, ts: msg.ts };
      if (via === 'p2p' && this.conn?.open) this._sendP2P(pong);
      else this.relay?.send(pong);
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
      this._stopHelloLoop();
      this.callbacks.onConfig?.({
        widthMm: msg.w,
        heightMm: msg.h,
        markerSizeMm: msg.ms,
        markerMarginMm: msg.mg,
        mset: msg.mset,
        qrSizeMm: msg.qr,
      });
    }
  }

  _sendHelloAndCalib() {
    const hello = { t: 'hello', v: 1, mset: this.mset };
    this._sendP2P(hello);
    this.relay?.send(hello);
    if (this._pendingCalib) {
      this._sendP2P(this._pendingCalib);
      this.relay?.send(this._pendingCalib);
      this._pendingCalib = null;
    }
  }

  _startHelloLoop() {
    this._stopHelloLoop();
    this._helloTimer = setInterval(() => {
      if (this.destroyed || this.receivedConfig) {
        this._stopHelloLoop();
        return;
      }
      this._sendHelloAndCalib();
    }, 1000);
  }

  _stopHelloLoop() {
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
    if (this.conn?.open || this.relay?.ready) {
      this._sendP2P(packet);
      this.relay?.send(packet);
    } else {
      this._pendingCalib = packet;
    }
  }

  sendPose({ x, y, z, mode, markerCount, confidence }) {
    const payload = {
      t: 'p',
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      z: Math.round(z * 10) / 10,
      m: mode,
      n: markerCount,
      c: Math.round((confidence ?? 1) * 100) / 100,
      rtt: this.rttMs !== null ? Math.round(this.rttMs) : undefined,
      ts: Date.now(),
    };

    // Primary: Direct WebRTC P2P DataChannel (zero relay traffic, up to 60Hz)
    if (this.conn?.open) {
      const dc = this.conn.dataChannel;
      if (!dc || dc.bufferedAmount <= 8192) {
        this._sendP2P(payload);
      }
      return;
    }

    // Fallback: WSS Relay (smooth 30Hz cap so broker stays super responsive)
    if (this.relay?.ready) {
      const now = performance.now();
      if (now - this._lastRelayPoseMs >= 33) {
        this._lastRelayPoseMs = now;
        this.relay.send(payload);
      }
    }
  }

  _sendP2P(payload) {
    if (this.conn && this.conn.open) {
      try {
        this.conn.send(payload);
      } catch {
        // ignore
      }
    }
  }

  _startPingLoop() {
    this._stopPingLoop();
    this._pingTimer = setInterval(() => {
      const pkt = { t: 'ping', id: ++this._pingSeq, ts: performance.now() };
      if (this.conn?.open) {
        this._sendP2P(pkt);
      } else if (this.relay?.ready) {
        this.relay.send(pkt);
      }
    }, 1200);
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

  _scheduleP2PRetry(delayMs = 3000) {
    if (this.destroyed || !this.roomId || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.destroyed && (!this.conn || !this.conn.open)) {
        if (this.peer && !this.peer.destroyed && this.peer.open) {
          this._openDataChannel();
        } else {
          this._startPeerJs();
        }
      }
    }, delayMs);
  }

  _clearTimers() {
    this._stopPingLoop();
    this._stopHelloLoop();
    this._clearOpenTimeout();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _setStatus(status, meta) {
    this.callbacks.onStatus?.(status, meta);
  }

  destroy() {
    this.destroyed = true;
    this._clearTimers();
    this.relay?.destroy();
    this.relay = null;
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
