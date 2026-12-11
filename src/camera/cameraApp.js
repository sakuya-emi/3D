/**
 * Camera Mode Controller:
 * - iOS-compliant start gesture requesting getUserMedia (environment) + DeviceMotion/Orientation permissions
 * - Supports direct QR URL pairing (?room=...&mset=...) AND built-in jsQR live scanner
 * - Runs HybridTracker (QR 4-corner initial calibration -> Layer A ArUco PnP -> Layer B WebXR / Flow+IMU)
 * - Streams ultra-low-latency 3D pose over PeerJS WebRTC DataChannel
 * - Records clean footage via CleanCanvasRecorder (preview HUD never burned into video)
 */

import { getMarkerIdsForSet } from '../shared/config.js';
import { CameraPeerClient } from '../shared/protocol.js';
import { HybridTracker } from '../tracking/hybridTracker.js';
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
    this.latestRecording = null;

    // Offscreen vision analysis canvas (fast 720px-wide frame for ArUco + jsQR + Optical Flow)
    this.visionCanvas = document.createElement('canvas');
    this.visionCtx = this.visionCanvas.getContext('2d', { willReadFrequently: true });

    // Telemetry metrics
    this.visionFps = 0;
    this._fpsFrames = 0;
    this._fpsAccumMs = 0;
    this._lastFrameMs = performance.now();
    this._lastPoseSendMs = 0;
    this._recTimerInterval = null;
    this._rafId = null;
    this.rttMs = null;
    this.connStatus = 'idle';
    this.lastResult = null;

    this.tracker = new HybridTracker({
      onWebXRChange: (active) => {
        if (this.els?.btnWebxr) {
          this.els.btnWebxr.classList.toggle('active', active);
          this.els.btnWebxr.textContent = active ? 'WebXR ON' : 'WebXR SLAM';
        }
      },
    });

    if (this.pairedRoom) {
      this.tracker.updateDisplayConfig({
        widthMm: initialParams.widthMm || 64.5,
        heightMm: initialParams.heightMm || 139.5,
        mset: this.pairedMset,
        markerSizeMm: initialParams.markerSizeMm,
        markerMarginMm: initialParams.markerMarginMm,
        qrSizeMm: initialParams.qrSizeMm,
      });
    }

    this._renderShell();
    this._bindElements();
    this.recorder = new CleanCanvasRecorder(this.els.video);
    this._bindEvents();
    this._checkWebXRSupport();
    this._initPeerClient();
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
        this.tracker.updateDisplayConfig(cfg);
        this.pairedMset = cfg.mset ?? this.pairedMset;
        this._refreshSessionLabels();
      },
      onError: () => {
        this._updateConnStatus('error');
      },
    });
  }

  async _checkWebXRSupport() {
    const supported = await this.tracker.webxr.checkSupport();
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
              <li>背面カメラ映像から専用ArUcoマーカーをリアルタイム追跡</li>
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
            <div>FPS</div><div id="cdbg-fps">--</div>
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
              <span>焦点距離補正: <strong id="val-focal" class="mono">0.85x</strong></span>
              <input type="range" id="range-focal" min="0.60" max="1.35" step="0.02" value="0.85" />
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
    });

    this.els.btnCancelQr.addEventListener('click', () => {
      this._setQrScanning(false);
    });

    this.els.btnWebxr.addEventListener('click', async () => {
      if (this.tracker.webxr.active) {
        await this.tracker.webxr.stop();
        this._showToast('WebXR SLAM を停止しました');
      } else {
        const ok = await this.tracker.webxr.start(this.els.stage);
        this._showToast(
          ok
            ? 'WebXR SLAM 補完を有効化しました'
            : 'WebXR を開始できませんでした（IMU+Flowを使用します）'
        );
      }
    });

    this.els.rangeFocal.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.tracker.setFocalScale(val);
      this.els.valFocal.textContent = `${val.toFixed(2)}x`;
    });

    this.els.toggleMarkerBoxes.addEventListener('change', (e) => {
      this.showMarkerBoxes = e.target.checked;
    });

    this.els.btnCropZoom.addEventListener('click', () => {
      this.cropIndex = (this.cropIndex + 1) % CROP_PRESETS.length;
      const zoom = CROP_PRESETS[this.cropIndex];
      this.recorder.setCropZoom(zoom);
      this.els.valCropZoom.textContent = `${zoom.toFixed(2)}×`;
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
    const imuGranted = await this.tracker.requestSensorPermissions();
    this.els.imuBadge.textContent = imuGranted ? 'IMU ON' : 'IMU OFF';
    this.els.imuBadge.classList.toggle('badge-ok', imuGranted);

    // 2. Request rear camera video stream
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
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });

      this.els.video.srcObject = this.stream;
      this.els.video.setAttribute('playsinline', '');
      this.els.video.muted = true;
      await this.els.video.play();

      // Read hardware zoom if reported by MediaTrackSettings
      const track = this.stream.getVideoTracks()[0];
      const settings = track?.getSettings?.();
      if (settings?.zoom && settings.zoom > 1) {
        this.tracker.setZoom(settings.zoom);
      }

      // Reveal live camera UI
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
      this._startVisionLoop();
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
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.els.hudCanvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.els.hudCanvas.height = Math.max(1, Math.round(rect.height * dpr));
  }

  _startVisionLoop() {
    const process = (now) => {
      if (!this.running) return;
      this._rafId = requestAnimationFrame(process);

      const video = this.els.video;
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

      // Measure vision loop FPS
      const dtMs = now - this._lastFrameMs;
      this._lastFrameMs = now;
      this._fpsFrames++;
      this._fpsAccumMs += dtMs;
      if (this._fpsAccumMs >= 500) {
        this.visionFps = Math.round((this._fpsFrames * 1000) / this._fpsAccumMs);
        this._fpsFrames = 0;
        this._fpsAccumMs = 0;
      }

      // Downscale frame into analysis canvas (~720px wide for fast ArUco corner accuracy)
      const targetW = Math.min(720, video.videoWidth);
      const targetH = Math.round((targetW * video.videoHeight) / video.videoWidth);
      if (this.visionCanvas.width !== targetW || this.visionCanvas.height !== targetH) {
        this.visionCanvas.width = targetW;
        this.visionCanvas.height = targetH;
      }
      this.visionCtx.drawImage(video, 0, 0, targetW, targetH);
      const imageData = this.visionCtx.getImageData(0, 0, targetW, targetH);

      // 1. In-app QR pairing + initial 4-corner perspective calibration
      if (this.qrScanning) {
        const qrHit = this.tracker.scanPairingQR(imageData, now);
        if (qrHit) {
          this.pairedRoom = qrHit.room;
          this.pairedMset = qrHit.mset;
          this._setQrScanning(false);
          this._refreshSessionLabels();
          this.client.connect(this.pairedRoom, this.pairedMset);
          if (qrHit.calibPose) {
            this.client.sendCalibration(qrHit.calibPose.pos);
            this._showToast(
              `接続＆初期キャリブレーション完了 (Z=${Math.round(qrHit.calibPose.pos.z)}mm)`
            );
          } else {
            this._showToast(`Room ${this.pairedRoom.toUpperCase()} に接続中...`);
          }
        }
      }

      // 2. Hybrid 3D pose tracking (Layer A ArUco -> Layer B WebXR / Flow+IMU)
      const result = this.tracker.processFrame(imageData, now);
      this.lastResult = result;

      // 3. Stream pose to Display over P2P WebRTC DataChannel (~60Hz max)
      if (this.pairedRoom && result && result.pos && now - this._lastPoseSendMs >= 14) {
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

      // 4. Update Preview-only HUD overlay & debug numbers
      this._updateTrackingIndicator(result);
      this._drawPreviewHud(result, targetW, targetH);
      this._updateDebugPanel(result);
    };

    this._rafId = requestAnimationFrame(process);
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

  /**
   * Renders preview-only visual aids (ArUco bounding quads, crop-zoom frame, QR reticle).
   * Completely separate from CleanCanvasRecorder so recordings stay 100% clean.
   */
  _drawPreviewHud(result, visionW, visionH) {
    const canvas = this.els.hudCanvas;
    const ctx = canvas.getContext('2d');
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    const video = this.els.video;
    if (!video.videoWidth || !video.videoHeight) return;

    // Map visionCanvas coordinates onto object-fit: cover preview viewport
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

    const sx = drawW / visionW;
    const sy = drawH / visionH;

    // Draw detected session ArUco markers
    if (this.showMarkerBoxes && result?.markers?.length) {
      ctx.lineWidth = Math.max(2, cw * 0.003);
      ctx.strokeStyle = '#22c55e';
      ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      ctx.font = `600 ${Math.max(12, Math.round(cw * 0.014))}px ui-monospace, monospace`;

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
        const ly = offsetY + pts[0].y * sy - 6;
        ctx.fillStyle = '#22c55e';
        ctx.fillText(`#${m.id}`, lx, ly);
        ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
      }
    }

    // Draw clean recording crop-guide rectangle when cropZoom > 1.0
    const cropZoom = CROP_PRESETS[this.cropIndex];
    if (cropZoom > 1.0) {
      const boxW = drawW / cropZoom;
      const boxH = drawH / cropZoom;
      const bx = offsetX + (drawW - boxW) * 0.5;
      const by = offsetY + (drawH - boxH) * 0.5;

      ctx.save();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.75)';
      ctx.lineWidth = Math.max(1.5, cw * 0.002);
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.restore();
    }

    // Draw QR scanner reticle when scanning
    if (this.qrScanning) {
      const size = Math.min(cw, ch) * 0.56;
      const rx = (cw - size) * 0.5;
      const ry = (ch - size) * 0.5;
      const len = size * 0.14;

      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = Math.max(3, cw * 0.004);
      ctx.beginPath();
      // TL
      ctx.moveTo(rx, ry + len); ctx.lineTo(rx, ry); ctx.lineTo(rx + len, ry);
      // TR
      ctx.moveTo(rx + size - len, ry); ctx.lineTo(rx + size, ry); ctx.lineTo(rx + size, ry + len);
      // BR
      ctx.moveTo(rx + size, ry + size - len); ctx.lineTo(rx + size, ry + size); ctx.lineTo(rx + size - len, ry + size);
      // BL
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

    // Show Web Share button when device supports native file sharing (great for iOS Photos!)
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
    this.recorder?.destroy();
    this.tracker?.destroy();
    this.client?.destroy();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
    }
    if (this.latestRecording?.url) {
      URL.revokeObjectURL(this.latestRecording.url);
    }
  }
}
