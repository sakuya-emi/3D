/**
 * Camera Mode Controller (High-Performance Web Worker Architecture):
 * - Offloads ArUco detection, jsQR scanning, Planar PnP, and Optical Flow to visionWorker.js
 *   using zero-copy Transferable pixel buffers so the main thread stays responsive at 60 FPS.
 * - Sends a new frame to the worker ONLY when idle AND when a fresh video frame has arrived.
 * - iOS-compliant start gesture requesting getUserMedia (environment) + DeviceMotion/Orientation.
 * - Records clean footage via CleanCanvasRecorder (preview HUD never burned into video).
 */

import { getMarkerIdsForSet } from '../shared/config.js';
import { CameraPeerClient } from '../shared/protocol.js';
import { OpticalFlowImuTracker } from '../tracking/opticalFlowImu.js';
import { WebXRAnchorTracker } from '../tracking/webxrTracker.js';
import { CleanCanvasRecorder } from './recorder.js';

const CROP_PRESETS = [1.0, 1.15, 1.25, 1.38];

export class CameraApp {
  constructor(rootEl, initialParams = {}) {
    this.root = rootEl;
    this.pairedRoom = initialParams.room ? String(initialParams.room).trim().toLowerCase() : null;
    this.pairedMset = initialParams.mset != null ? Number(initialParams.mset) : 0;

    this.stream = null;
    this.running = false;
    this.qrScanning = !this.pairedRoom;
    this.showMarkerBoxes = true;
    this.debugOpen = false;
    this.cropIndex = 0;
    this.visionMaxDim = 540; // Caps longest side (540x304 landscape or 304x540 portrait)
    this.latestRecording = null;

    // Offscreen downscale canvas for worker input
    this.visionCanvas = document.createElement('canvas');
    this.visionCtx = this.visionCanvas.getContext('2d', { willReadFrequently: true });

    // Worker pipeline state (zero backlog: never queues frames)
    this.worker = null;
    this.workerBusy = false;
    this.lastVideoTime = -1;
    this._lastImuForwardMs = 0;

    // Telemetry metrics
    this.visionFps = 0;
    this._visionFrames = 0;
    this._fpsWindowStartMs = performance.now();
    this._lastPoseSendMs = 0;
    this._recTimerInterval = null;
    this._rafId = null;
    this.rttMs = null;
    this.connStatus = 'idle';
    this.lastResult = null;
    this.lastVisionW = 448;
    this.lastVisionH = 252;

    // Main-thread sensor bridges (DeviceMotion + optional WebXR)
    this.imuBridge = new OpticalFlowImuTracker();
    this.webxr = new WebXRAnchorTracker((active) => {
      if (this.els?.btnWebxr) {
        this.els.btnWebxr.classList.toggle('active', active);
        this.els.btnWebxr.textContent = active ? 'WebXR ON' : 'WebXR SLAM';
      }
    });

    this.initialDisplayConfig = {
      widthMm: initialParams.widthMm || 64.5,
      heightMm: initialParams.heightMm || 139.5,
      mset: this.pairedMset,
      markerSizeMm: initialParams.markerSizeMm,
      markerMarginMm: initialParams.markerMarginMm,
      qrSizeMm: initialParams.qrSizeMm,
    };

    this._renderShell();
    this._bindElements();
    this.recorder = new CleanCanvasRecorder(this.els.video);
    this._bindEvents();
    this._initWorker();
    this._checkWebXRSupport();
    this._initPeerClient();
  }

  _initWorker() {
    this.worker = new Worker(new URL('../tracking/visionWorker.js', import.meta.url), {
      type: 'module',
    });

    this.worker.postMessage({ type: 'config', config: this.initialDisplayConfig });

    this.worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || msg.type !== 'result') return;
      this.workerBusy = false;

      const now = performance.now();
      this._visionFrames++;
      if (now - this._fpsWindowStartMs >= 500) {
        this.visionFps = Math.round((this._visionFrames * 1000) / (now - this._fpsWindowStartMs));
        this._visionFrames = 0;
        this._fpsWindowStartMs = now;
      }

      this.lastVisionW = msg.width;
      this.lastVisionH = msg.height;

      // Handle QR pairing hit + initial 4-corner calibration
      if (msg.qrHit && this.qrScanning) {
        const qrHit = msg.qrHit;
        this.pairedRoom = qrHit.room;
        this.pairedMset = qrHit.mset;
        this._setQrScanning(false);
        this._refreshSessionLabels();
        this.client.connect(this.pairedRoom, this.pairedMset);
        if (qrHit.calibPos) {
          this.webxr.syncAnchor(qrHit.calibPos, qrHit.calibR);
          this.client.sendCalibration(qrHit.calibPos);
          this._showToast(
            `接続＆初期キャリブレーション完了 (Z=${Math.round(qrHit.calibPos.z)}mm)`
          );
        } else {
          this._showToast(`Room ${this.pairedRoom.toUpperCase()} に接続中...`);
        }
      }

      const result = msg.result;
      if (!result) return;
      this.lastResult = result;

      // Sync WebXR SLAM anchor whenever Layer A has absolute marker lock
      if (result.mode === 'marker' && result.pos && result.R) {
        this.webxr.syncAnchor(result.pos, result.R);
      }

      // Stream pose over WebRTC P2P DataChannel
      if (this.pairedRoom && result.pos && now - this._lastPoseSendMs >= 16) {
        this._lastPoseSendMs = now;
        this.client.sendPose({
          x: result.pos.x,
          y: result.pos.y,
          z: result.pos.z,
          mode: result.mode,
          markerCount: result.markerCount,
          confidence: result.confidence,
        });
      }

      this._updateTrackingIndicator(result);
      this._drawPreviewHud(result, msg.width, msg.height);
      this._updateDebugPanel(result);
    };
  }

  _initPeerClient() {
    this.client = new CameraPeerClient({
      onStatus: (status) => {
        this.connStatus = status;
        this._updateConnStatus(status);
      },
      onRtt: (rtt) => {
        this.rttMs = rtt;
      },
      onConfig: (cfg) => {
        this.worker?.postMessage({ type: 'config', config: cfg });
        this.pairedMset = cfg.mset ?? this.pairedMset;
        this._refreshSessionLabels();
      },
      onError: () => {
        this._updateConnStatus('error');
      },
    });
  }

  async _checkWebXRSupport() {
    const supported = await this.webxr.checkSupport();
    if (this.els.btnWebxr) {
      this.els.btnWebxr.classList.toggle('hidden', !supported);
    }
  }

  _renderShell() {
    const hasInitialRoom = Boolean(this.pairedRoom);
    const roomSummary = hasInitialRoom
      ? `ペアリング先 Room: <strong>${this.pairedRoom.toUpperCase()}</strong> / ArUco Set #${this.pairedMset}`
      : '起動後、Display端末のQRコードを映すと自動で1対1接続＆初期キャリブレーションを行います。';

    this.root.innerHTML = `
      <div class="camera-stage" id="camera-stage">
        <video id="camera-video" class="camera-video" playsinline autoplay muted></video>
        <!-- Preview-only HUD Canvas (marker boxes, crop frame, QR reticle — NEVER recorded!) -->
        <canvas id="camera-hud-canvas" class="camera-hud-canvas"></canvas>

        <!-- iOS-Safe Explicit Start Gate -->
        <section class="start-gate" id="camera-start-gate">
          <div class="gate-card">
            <div class="eyebrow">CAMERA MODE · TRACK &amp; RECORD</div>
            <h1>撮影・トラッキングを開始</h1>
            <p class="gate-desc">${roomSummary}</p>

            <ul class="gate-checklist">
              <li>Web Worker 非同期処理で滑らかに専用ArUcoマーカーを追跡</li>
              <li>マーカー消失時は IMU（ジャイロ/加速度）＋オプティカルフローで自動補完</li>
              <li>トラッキングHUDは録画映像に焼き込まれません</li>
            </ul>

            <div class="gate-error hidden" id="gate-error"></div>

            <div class="gate-actions">
              <button type="button" class="btn-primary btn-lg" id="btn-start-camera">
                カメラ＆センサーを許可して開始
              </button>
              <a href="./" class="btn-secondary">モード選択へ戻る</a>
            </div>
          </div>
        </section>

        <!-- Top Preview HUD (Preview Only) -->
        <header class="camera-topbar hidden" id="camera-topbar">
          <div class="topbar-group">
            <a class="icon-btn" href="./" title="戻る" aria-label="戻る">←</a>
            <div class="status-pill" id="track-pill">
              <span class="status-dot dot-red" id="track-dot"></span>
              <span id="track-label">未検出</span>
            </div>
            <div class="status-pill pill-subtle" id="cam-conn-pill">
              <span class="status-dot dot-amber" id="cam-conn-dot"></span>
              <span id="cam-conn-label">未接続</span>
            </div>
          </div>
          <div class="topbar-group">
            <button type="button" class="pill-btn hidden" id="btn-webxr">WebXR SLAM</button>
            <button type="button" class="pill-btn" id="btn-rescan-qr">QR読取</button>
            <button type="button" class="pill-btn" id="btn-cam-debug">デバッグ</button>
          </div>
        </header>

        <!-- QR Scan Banner -->
        <div class="qr-scan-banner hidden" id="qr-scan-banner">
          <div class="scan-banner-inner">
            <span>Display端末のQRコードを枠内に映してください</span>
            <button type="button" class="btn-ghost-sm hidden" id="btn-cancel-qr">キャンセル</button>
          </div>
        </div>

        <!-- Calibration Toast -->
        <div class="toast hidden" id="camera-toast"></div>

        <!-- Collapsible Debug Panel -->
        <aside class="debug-panel hidden" id="cam-debug-panel">
          <div class="debug-head">
            <span class="mono">CAMERA TELEMETRY</span>
            <span class="badge" id="imu-badge">IMU --</span>
          </div>
          <div class="debug-grid mono">
            <div>VISION FPS</div><div id="cdbg-fps">--</div>
            <div>RTT</div><div id="cdbg-rtt">-- ms</div>
            <div>MODE</div><div id="cdbg-mode">lost</div>
            <div>MARKERS</div><div id="cdbg-markers">0 / 4</div>
            <div>RMSE</div><div id="cdbg-rmse">-- px</div>
            <div>POS X</div><div id="cdbg-x">0.0 mm</div>
            <div>POS Y</div><div id="cdbg-y">0.0 mm</div>
            <div>POS Z</div><div id="cdbg-z">420.0 mm</div>
            <div>SESSION</div><div id="cdbg-session">--</div>
          </div>
          <div class="debug-controls">
            <label class="debug-slider-label">
              <span>解析解像度（長辺上限）</span>
              <select id="select-vision-res" class="debug-select">
                <option value="420">超軽量 (420px)</option>
                <option value="540" selected>標準・バランス (540px)</option>
                <option value="680">遠距離・高精度 (680px)</option>
              </select>
            </label>
            <label class="debug-slider-label">
              <span>焦点距離補正: <strong id="val-focal" class="mono">0.78x</strong></span>
              <input type="range" id="range-focal" min="0.55" max="1.30" step="0.02" value="0.78" />
            </label>
            <label class="toggle-row-sm">
              <span>プレビューにマーカー枠を表示</span>
              <input type="checkbox" id="toggle-marker-boxes" checked />
            </label>
          </div>
        </aside>

        <!-- Bottom Recording Control Deck -->
        <footer class="camera-dock hidden" id="camera-dock">
          <div class="dock-left">
            <button type="button" class="dock-chip" id="btn-crop-zoom" title="録画時のクロップ拡大（四隅マーカーを目立たなくする）">
              <span class="chip-k">CROP</span>
              <strong id="val-crop-zoom" class="mono">1.00×</strong>
            </button>
          </div>

          <div class="dock-center">
            <div class="rec-timer hidden mono" id="rec-timer">
              <span class="rec-pulse"></span>
              <span id="rec-timer-text">00:00</span>
            </div>
            <button type="button" class="shutter-btn" id="btn-record" aria-label="録画開始/停止">
              <span class="shutter-core"></span>
            </button>
          </div>

          <div class="dock-right">
            <button type="button" class="dock-chip hidden" id="btn-open-last-clip">
              <span class="chip-k">CLIP</span>
              <strong>再生/保存</strong>
            </button>
          </div>
        </footer>

        <!-- Recording Review & Save/Share Modal -->
        <section class="review-modal hidden" id="review-modal" aria-label="録画プレビューと保存">
          <div class="review-card">
            <div class="qr-card-head">
              <div>
                <div class="eyebrow">RECORDING READY · CLEAN FEED</div>
                <h3>録画完了</h3>
              </div>
              <button type="button" class="icon-btn" id="btn-close-review">✕</button>
            </div>

            <video id="review-video" class="review-video" controls playsinline></video>

            <div class="review-meta mono" id="review-meta"></div>

            <div class="review-actions">
              <button type="button" class="btn-primary" id="btn-download-clip">端末に保存</button>
              <button type="button" class="btn-secondary hidden" id="btn-share-clip">共有 / 写真に保存</button>
              <button type="button" class="btn-secondary" id="btn-discard-review">続けて撮影</button>
            </div>
          </div>
        </section>
      </div>
    `;
  }

  _bindElements() {
    const q = (id) => this.root.querySelector(`#${id}`);
    this.els = {
      stage: q('camera-stage'),
      video: q('camera-video'),
      hudCanvas: q('camera-hud-canvas'),
      startGate: q('camera-start-gate'),
      gateError: q('gate-error'),
      btnStartCamera: q('btn-start-camera'),
      topbar: q('camera-topbar'),
      trackDot: q('track-dot'),
      trackLabel: q('track-label'),
      camConnDot: q('cam-conn-dot'),
      camConnLabel: q('cam-conn-label'),
      btnWebxr: q('btn-webxr'),
      btnRescanQr: q('btn-rescan-qr'),
      btnCamDebug: q('btn-cam-debug'),
      qrScanBanner: q('qr-scan-banner'),
      btnCancelQr: q('btn-cancel-qr'),
      toast: q('camera-toast'),
      debugPanel: q('cam-debug-panel'),
      imuBadge: q('imu-badge'),
      cdbgFps: q('cdbg-fps'),
      cdbgRtt: q('cdbg-rtt'),
      cdbgMode: q('cdbg-mode'),
      cdbgMarkers: q('cdbg-markers'),
      cdbgRmse: q('cdbg-rmse'),
      cdbgX: q('cdbg-x'),
      cdbgY: q('cdbg-y'),
      cdbgZ: q('cdbg-z'),
      cdbgSession: q('cdbg-session'),
      selectVisionRes: q('select-vision-res'),
      rangeFocal: q('range-focal'),
      valFocal: q('val-focal'),
      toggleMarkerBoxes: q('toggle-marker-boxes'),
      dock: q('camera-dock'),
      btnCropZoom: q('btn-crop-zoom'),
      valCropZoom: q('val-crop-zoom'),
      recTimer: q('rec-timer'),
      recTimerText: q('rec-timer-text'),
      btnRecord: q('btn-record'),
      btnOpenLastClip: q('btn-open-last-clip'),
      reviewModal: q('review-modal'),
      btnCloseReview: q('btn-close-review'),
      reviewVideo: q('review-video'),
      reviewMeta: q('review-meta'),
      btnDownloadClip: q('btn-download-clip'),
      btnShareClip: q('btn-share-clip'),
      btnDiscardReview: q('btn-discard-review'),
    };
  }

  _bindEvents() {
    this.els.btnStartCamera.addEventListener('click', () => this._handleStartGesture());

    this.els.btnCamDebug.addEventListener('click', () => {
      this.debugOpen = !this.debugOpen;
      this.els.debugPanel.classList.toggle('hidden', !this.debugOpen);
      this.els.btnCamDebug.classList.toggle('active', this.debugOpen);
    });

    this.els.btnRescanQr.addEventListener('click', () => {
      this._setQrScanning(!this.qrScanning);
      this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
    });

    this.els.btnCancelQr.addEventListener('click', () => {
      this._setQrScanning(false);
      this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
    });

    this.els.btnWebxr.addEventListener('click', async () => {
      if (this.webxr.active) {
        await this.webxr.stop();
        this._showToast('WebXR SLAM を停止しました');
      } else {
        const ok = await this.webxr.start(this.els.stage);
        this._showToast(
          ok
            ? 'WebXR SLAM 補完を有効化しました'
            : 'WebXR を開始できませんでした（IMU+Flowを使用します）'
        );
      }
    });

    this.els.selectVisionRes.addEventListener('change', (e) => {
      this.visionMaxDim = Number(e.target.value) || 540;
    });

    this.els.rangeFocal.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.worker?.postMessage({ type: 'params', focalScale: val });
      this.els.valFocal.textContent = `${val.toFixed(2)}x`;
    });

    this.els.toggleMarkerBoxes.addEventListener('change', (e) => {
      this.showMarkerBoxes = e.target.checked;
      this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
    });

    this.els.btnCropZoom.addEventListener('click', () => {
      this.cropIndex = (this.cropIndex + 1) % CROP_PRESETS.length;
      const zoom = CROP_PRESETS[this.cropIndex];
      this.recorder.setCropZoom(zoom);
      this.els.valCropZoom.textContent = `${zoom.toFixed(2)}×`;
      this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
      this._showToast(
        zoom > 1
          ? `録画クロップ ${zoom.toFixed(2)}×（四隅マーカーを枠外へ）`
          : '録画クロップ解除（1.00× フル画角）'
      );
    });

    this.els.btnRecord.addEventListener('click', () => this._toggleRecording());

    this.els.btnOpenLastClip.addEventListener('click', () => {
      if (this.latestRecording) {
        this._openReviewModal(this.latestRecording);
      }
    });

    this.els.btnCloseReview.addEventListener('click', () => this._closeReviewModal());
    this.els.btnDiscardReview.addEventListener('click', () => this._closeReviewModal());

    this.els.btnDownloadClip.addEventListener('click', () => this._downloadLatestClip());
    this.els.btnShareClip.addEventListener('click', () => this._shareLatestClip());

    window.addEventListener('resize', () => this._syncHudCanvasSize());
  }

  /**
   * Executed directly inside the user's button tap event for full iOS Safari compliance.
   */
  async _handleStartGesture() {
    this.els.btnStartCamera.disabled = true;
    this.els.btnStartCamera.textContent = 'カメラを起動中...';
    this.els.gateError.classList.add('hidden');

    // 1. Request iOS DeviceMotion / DeviceOrientation permissions inside click handler
    const imuGranted = await this.imuBridge.requestPermissions();
    this.els.imuBadge.textContent = imuGranted ? 'IMU ON' : 'IMU OFF';
    this.els.imuBadge.classList.toggle('badge-ok', imuGranted);

    // 2. Request rear camera video stream (720p max keeps mobile decode & recording fast)
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._showGateError(
        'カメラAPIが利用できません。HTTPS接続（GitHub Pagesまたはmkcert/トンネル）でアクセスしてください。'
      );
      return;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 960, max: 1280 },
          height: { ideal: 540, max: 720 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      });

      this.els.video.srcObject = this.stream;
      this.els.video.setAttribute('playsinline', '');
      this.els.video.muted = true;
      await this.els.video.play();

      const track = this.stream.getVideoTracks()[0];
      const settings = track?.getSettings?.();
      if (settings?.zoom && settings.zoom > 1) {
        this.worker?.postMessage({ type: 'params', zoom: settings.zoom });
      }

      this.els.startGate.classList.add('hidden');
      this.els.topbar.classList.remove('hidden');
      this.els.dock.classList.remove('hidden');

      this._syncHudCanvasSize();
      this._refreshSessionLabels();

      if (this.pairedRoom) {
        this._setQrScanning(false);
        this.client.connect(this.pairedRoom, this.pairedMset);
      } else {
        this._setQrScanning(true);
      }

      this.running = true;
      this._startFramePump();
    } catch (err) {
      const msg =
        err?.name === 'NotAllowedError'
          ? 'カメラへのアクセスが拒否されました。ブラウザ設定でカメラ権限を許可してください。'
          : `カメラ起動エラー: ${err?.message || err}`;
      this._showGateError(msg);
    }
  }

  _showGateError(message) {
    this.els.gateError.textContent = message;
    this.els.gateError.classList.remove('hidden');
    this.els.btnStartCamera.disabled = false;
    this.els.btnStartCamera.textContent = 'もう一度試す';
  }

  _setQrScanning(active) {
    this.qrScanning = active;
    this.els.qrScanBanner.classList.toggle('hidden', !active);
    this.els.btnCancelQr.classList.toggle('hidden', !this.pairedRoom);
    this.els.btnRescanQr.classList.toggle('active', active);
  }

  _refreshSessionLabels() {
    if (this.pairedRoom) {
      const ids = getMarkerIdsForSet(this.pairedMset).join(',');
      this.els.cdbgSession.textContent = `${this.pairedRoom} [${ids}]`;
    } else {
      this.els.cdbgSession.textContent = 'unpaired';
    }
  }

  _updateConnStatus(status) {
    const map = {
      idle: { text: '未接続', dot: 'dot-amber' },
      connecting: { text: '接続中...', dot: 'dot-amber' },
      reconnecting: { text: '再接続中', dot: 'dot-amber' },
      connected: { text: `接続済 (${this.pairedRoom || ''})`, dot: 'dot-green' },
      error: { text: '通信エラー', dot: 'dot-red' },
    };
    const info = map[status] || map.idle;
    this.els.camConnLabel.textContent = info.text;
    this.els.camConnDot.className = `status-dot ${info.dot}`;
  }

  _syncHudCanvasSize() {
    const rect = this.els.stage.getBoundingClientRect();
    // Use 1x pixel ratio for preview overlay canvas (4x less fill cost than Retina dpr=2)
    this.els.hudCanvas.width = Math.max(1, Math.round(rect.width));
    this.els.hudCanvas.height = Math.max(1, Math.round(rect.height));
  }

  /**
   * Lightweight frame pump: only copies & transfers a frame when the Worker is idle
   * and the video element has actually decoded a new frame (zero queue buildup).
   */
  _startFramePump() {
    const pump = (now) => {
      if (!this.running) return;
      this._rafId = requestAnimationFrame(pump);

      // Forward fresh IMU telemetry to worker (~30Hz)
      if (this.imuBridge.imuActive && now - this._lastImuForwardMs >= 30) {
        this._lastImuForwardMs = now;
        this.worker?.postMessage({
          type: 'imu',
          nowMs: now,
          gyro: { ...this.imuBridge.gyroRadPerSec },
          accel: { ...this.imuBridge.linearAccel },
        });
      }

      if (this.workerBusy || !this.worker) return;

      const video = this.els.video;
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

      // Skip duplicate frames when camera delivers 30fps on a 60/120Hz screen
      if (video.currentTime === this.lastVideoTime) return;
      this.lastVideoTime = video.currentTime;

      const maxSide = Math.max(video.videoWidth, video.videoHeight);
      const downScale = Math.min(1, this.visionMaxDim / maxSide);
      const targetW = Math.max(160, Math.round(video.videoWidth * downScale));
      const targetH = Math.max(160, Math.round(video.videoHeight * downScale));
      if (this.visionCanvas.width !== targetW || this.visionCanvas.height !== targetH) {
        this.visionCanvas.width = targetW;
        this.visionCanvas.height = targetH;
      }

      this.visionCtx.drawImage(video, 0, 0, targetW, targetH);
      const imageData = this.visionCtx.getImageData(0, 0, targetW, targetH);
      const buffer = imageData.data.buffer;

      const xrFallback = this.webxr.active ? this.webxr.getFallbackPose() : null;

      this.workerBusy = true;
      this.worker.postMessage(
        {
          type: 'frame',
          buffer,
          width: targetW,
          height: targetH,
          qrScanning: this.qrScanning,
          baseHref: window.location.href,
          nowMs: now,
          xrFallback,
        },
        [buffer] // Zero-copy transfer to worker
      );
    };

    this._rafId = requestAnimationFrame(pump);
  }

  _updateTrackingIndicator(result) {
    if (!result) return;
    if (result.mode === 'marker') {
      this.els.trackDot.className = 'status-dot dot-green';
      this.els.trackLabel.textContent = `マーカー追従 (${result.markerCount}/4)`;
    } else if (result.mode === 'webxr') {
      this.els.trackDot.className = 'status-dot dot-amber';
      this.els.trackLabel.textContent = 'WebXR SLAM 補完';
    } else if (result.mode === 'flow_imu') {
      this.els.trackDot.className = 'status-dot dot-amber';
      this.els.trackLabel.textContent = 'Flow+IMU 慣性補完';
    } else {
      this.els.trackDot.className = 'status-dot dot-red';
      this.els.trackLabel.textContent = this.qrScanning ? 'QRスキャン中' : 'ロスト';
    }
  }

  _drawPreviewHud(result, visionW, visionH) {
    const canvas = this.els.hudCanvas;
    const ctx = canvas.getContext('2d');
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    const video = this.els.video;
    if (!video.videoWidth || !video.videoHeight) return;

    const videoAspect = video.videoWidth / video.videoHeight;
    const canvasAspect = cw / ch;
    let drawW, drawH, offsetX, offsetY;
    if (videoAspect > canvasAspect) {
      drawH = ch;
      drawW = ch * videoAspect;
      offsetX = (cw - drawW) * 0.5;
      offsetY = 0;
    } else {
      drawW = cw;
      drawH = cw / videoAspect;
      offsetX = 0;
      offsetY = (ch - drawH) * 0.5;
    }

    const sx = drawW / Math.max(1, visionW);
    const sy = drawH / Math.max(1, visionH);

    if (this.showMarkerBoxes && result?.markers?.length) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#22c55e';
      ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      ctx.font = '600 12px ui-monospace, monospace';

      for (const m of result.markers) {
        const pts = m.corners;
        ctx.beginPath();
        ctx.moveTo(offsetX + pts[0].x * sx, offsetY + pts[0].y * sy);
        for (let i = 1; i < 4; i++) {
          ctx.lineTo(offsetX + pts[i].x * sx, offsetY + pts[i].y * sy);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        const lx = offsetX + pts[0].x * sx;
        const ly = offsetY + pts[0].y * sy - 5;
        ctx.fillStyle = '#22c55e';
        ctx.fillText(`#${m.id}`, lx, ly);
        ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      }
    }

    const cropZoom = CROP_PRESETS[this.cropIndex];
    if (cropZoom > 1.0) {
      const boxW = drawW / cropZoom;
      const boxH = drawH / cropZoom;
      const bx = offsetX + (drawW - boxW) * 0.5;
      const by = offsetY + (drawH - boxH) * 0.5;

      ctx.save();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.78)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.restore();
    }

    if (this.qrScanning) {
      const size = Math.min(cw, ch) * 0.56;
      const rx = (cw - size) * 0.5;
      const ry = (ch - size) * 0.5;
      const len = size * 0.14;

      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(rx, ry + len); ctx.lineTo(rx, ry); ctx.lineTo(rx + len, ry);
      ctx.moveTo(rx + size - len, ry); ctx.lineTo(rx + size, ry); ctx.lineTo(rx + size, ry + len);
      ctx.moveTo(rx + size, ry + size - len); ctx.lineTo(rx + size, ry + size); ctx.lineTo(rx + size - len, ry + size);
      ctx.moveTo(rx + len, ry + size); ctx.lineTo(rx, ry + size); ctx.lineTo(rx, ry + size - len);
      ctx.stroke();
    }
  }

  _updateDebugPanel(result) {
    if (!this.debugOpen || !result) return;
    this.els.cdbgFps.textContent = `${this.visionFps} fps`;
    this.els.cdbgRtt.textContent = this.rttMs !== null ? `${Math.round(this.rttMs)} ms` : '-- ms';
    this.els.cdbgMode.textContent = result.mode;
    this.els.cdbgMarkers.textContent = `${result.markerCount} / 4`;
    this.els.cdbgRmse.textContent = result.rmsePx != null ? `${result.rmsePx.toFixed(2)} px` : '-- px';
    if (result.pos) {
      this.els.cdbgX.textContent = `${result.pos.x.toFixed(1)} mm`;
      this.els.cdbgY.textContent = `${result.pos.y.toFixed(1)} mm`;
      this.els.cdbgZ.textContent = `${result.pos.z.toFixed(1)} mm`;
    }
  }

  async _toggleRecording() {
    if (!this.recorder.isRecording) {
      if (!this.recorder.isSupported) {
        this._showToast('このブラウザは録画（MediaRecorder）に非対応です');
        return;
      }
      const started = this.recorder.start();
      if (!started) {
        this._showToast('録画を開始できませんでした');
        return;
      }
      this.els.btnRecord.classList.add('recording');
      this.els.recTimer.classList.remove('hidden');
      this.els.recTimerText.textContent = '00:00';
      this._recTimerInterval = setInterval(() => {
        const sec = Math.floor(this.recorder.getElapsedMs() / 1000);
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        this.els.recTimerText.textContent = `${mm}:${ss}`;
      }, 250);
    } else {
      clearInterval(this._recTimerInterval);
      this.els.btnRecord.classList.remove('recording');
      this.els.recTimer.classList.add('hidden');
      const clip = await this.recorder.stop();
      if (clip) {
        if (this.latestRecording?.url) {
          URL.revokeObjectURL(this.latestRecording.url);
        }
        this.latestRecording = clip;
        this.els.btnOpenLastClip.classList.remove('hidden');
        this._openReviewModal(clip);
      }
    }
  }

  _openReviewModal(clip) {
    this.els.reviewVideo.src = clip.url;
    const sec = (clip.durationMs / 1000).toFixed(1);
    const mb = (clip.sizeBytes / (1024 * 1024)).toFixed(2);
    this.els.reviewMeta.textContent = `${clip.ext.toUpperCase()} · ${sec}s · ${mb} MB`;

    const canShareFiles =
      typeof navigator.canShare === 'function' &&
      typeof File !== 'undefined' &&
      navigator.canShare({
        files: [new File([clip.blob], clip.filename, { type: clip.mimeType })],
      });
    this.els.btnShareClip.classList.toggle('hidden', !canShareFiles);
    this.els.reviewModal.classList.remove('hidden');
  }

  _closeReviewModal() {
    this.els.reviewVideo.pause();
    this.els.reviewModal.classList.add('hidden');
  }

  _downloadLatestClip() {
    if (!this.latestRecording) return;
    const a = document.createElement('a');
    a.href = this.latestRecording.url;
    a.download = this.latestRecording.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    this._showToast('録画ファイルを保存しました');
  }

  async _shareLatestClip() {
    if (!this.latestRecording || !navigator.share) return;
    try {
      const file = new File(
        [this.latestRecording.blob],
        this.latestRecording.filename,
        { type: this.latestRecording.mimeType }
      );
      await navigator.share({
        title: 'Spatial Window 3D Recording',
        files: [file],
      });
    } catch {
      // User canceled share sheet
    }
  }

  _showToast(message) {
    this.els.toast.textContent = message;
    this.els.toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.els.toast.classList.add('hidden');
    }, 2800);
  }

  destroy() {
    this.running = false;
    if (this._rafId !== null) cancelAnimationFrame(this._rafId);
    clearInterval(this._recTimerInterval);
    clearTimeout(this._toastTimer);
    this.worker?.terminate();
    this.recorder?.destroy();
    this.imuBridge?.stopImu();
    this.webxr?.stop();
    this.client?.destroy();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
    }
    if (this.latestRecording?.url) {
      URL.revokeObjectURL(this.latestRecording.url);
    }
  }
}
