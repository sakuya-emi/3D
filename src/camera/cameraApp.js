/**
 * Camera Mode Controller (High-Performance Web Worker + Live Optical Lens Calibration):
 * - Offloads ArUco detection, jsQR scanning, Planar PnP (with radial k1 fisheye undistortion),
 *   and Optical Flow to visionWorker.js via zero-copy Transferable pixel buffers.
 * - Includes a 1-tap Optical/Fisheye Calibration Panel (Lens presets, k1 undistortion slider,
 *   focal scale slider, hardware optical zoom slider when supported, and live Yaw/Pitch/RMSE meter).
 * - Records clean footage via CleanCanvasRecorder (preview HUD never burned into video).
 */

import { CAMERA_LENS_PRESETS, getMarkerIdsForSet } from '../shared/config.js';
import { CameraPeerClient } from '../shared/protocol.js';
import { OpticalFlowImuTracker } from '../tracking/opticalFlowImu.js';
import { WebXRAnchorTracker } from '../tracking/webxrTracker.js';
import { CleanCanvasRecorder } from './recorder.js';

const CROP_PRESETS = [1.0, 1.15, 1.25, 1.38];
const CAM_OPTICS_KEY = 'spatial-window-camera-optics-v1';

const DEFAULT_OPTICS = {
  presetId: 'std',
  focalScale: 0.78,
  k1: 0.06,
  hwZoom: 1.0,
};

export class CameraApp {
  constructor(rootEl, initialParams = {}) {
    this.root = rootEl;
    this.pairedRoom = initialParams.room ? String(initialParams.room).trim().toLowerCase() : null;
    this.pairedMset = initialParams.mset != null ? Number(initialParams.mset) : 0;

    this.optics = this._loadOptics();
    this.hwZoomCaps = null; // { min, max, step } if MediaTrack supports hardware zoom
    this.videoTrack = null;

    this.stream = null;
    this.running = false;
    this.qrScanning = !this.pairedRoom;
    this.showMarkerBoxes = true;
    this.debugOpen = false;
    this.opticsOpen = false;
    this.cropIndex = 0;
    this.visionMaxDim = 540; // Caps longest side (540x304 landscape or 304x540 portrait)
    this.latestRecording = null;

    // Offscreen downscale canvas for ArUco tracking worker input
    this.visionCanvas = document.createElement('canvas');
    this.visionCtx = this.visionCanvas.getContext('2d', { willReadFrequently: true });

    // Dedicated high-resolution QR scan canvas (560x560 crisp center crop straight from native video)
    this.qrCanvas = document.createElement('canvas');
    this.qrCtx = this.qrCanvas.getContext('2d', { willReadFrequently: true });
    this.qrScanBusy = false;
    this._lastQrTickMs = 0;
    this._qrScanFlip = false;
    this.qrFlashUntilMs = 0;
    this.barcodeDetector = null;
    if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
      try {
        this.barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        this.barcodeDetector = null;
      }
    }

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
    this.lastVisionW = 540;
    this.lastVisionH = 304;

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

    // If opened via native smartphone QR scan (?room=...), connect IMMEDIATELY on page load
    // so the Display phone switches out of QR mode right away even before tapping Start!
    if (this.pairedRoom) {
      this.client.connect(this.pairedRoom, this.pairedMset);
    }
  }

  _loadOptics() {
    try {
      const raw = localStorage.getItem(CAM_OPTICS_KEY);
      if (raw) return { ...DEFAULT_OPTICS, ...JSON.parse(raw) };
    } catch {
      // ignore
    }
    return { ...DEFAULT_OPTICS };
  }

  _saveOptics() {
    try {
      localStorage.setItem(CAM_OPTICS_KEY, JSON.stringify(this.optics));
    } catch {
      // ignore
    }
  }

  _pushOpticsToWorker() {
    this.worker?.postMessage({
      type: 'params',
      focalScale: this.optics.focalScale,
      k1: this.optics.k1,
      zoom: this.optics.hwZoom,
    });
  }

  _initWorker() {
    this.worker = new Worker(new URL('../tracking/visionWorker.js', import.meta.url), {
      type: 'module',
    });

    this.worker.postMessage({ type: 'config', config: this.initialDisplayConfig });
    this._pushOpticsToWorker();

    this.worker.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;

      if (msg.type === 'qr_result') {
        this.qrScanBusy = false;
        if (msg.qrHit && this.qrScanning) {
          this._handleQrRecognized(msg.qrHit);
        } else if (msg.rawNonPairing && this.qrScanning) {
          this._showToast('このアプリ以外のQRコードです。Display画面のQRを映してください');
        }
        return;
      }

      if (msg.type !== 'result') return;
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

      const result = msg.result;
      if (!result) return;
      this.lastResult = result;

      if (result.mode === 'marker' && result.pos && result.R) {
        this.webxr.syncAnchor(result.pos, result.R);
      }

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
      this._updateOpticsMeter(result);
      this._updateDebugPanel(result);
    };
  }

  _handleQrRecognized(qrHit) {
    this.pairedRoom = qrHit.room;
    this.pairedMset = qrHit.mset;
    this.qrFlashUntilMs = performance.now() + 500;
    try {
      navigator.vibrate?.(45);
    } catch {
      // ignore
    }
    this._setQrScanning(false);
    this._refreshSessionLabels();
    this.client.connect(this.pairedRoom, this.pairedMset);
    if (qrHit.calibPos) {
      this.webxr.syncAnchor(qrHit.calibPos, qrHit.calibR);
      this.client.sendCalibration(qrHit.calibPos);
      this._showToast(
        `QR認識！Room ${this.pairedRoom.toUpperCase()} に接続中 (初期Z=${Math.round(qrHit.calibPos.z)}mm)`
      );
    } else {
      this._showToast(`QR認識！Room ${this.pairedRoom.toUpperCase()} に接続中...`);
    }
    this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
  }

  _initPeerClient() {
    this.client = new CameraPeerClient({
      onStatus: (status, meta) => {
        this.connStatus = status;
        this._updateConnStatus(status, meta);
      },
      onTransport: (transport) => {
        if (this.connStatus === 'connected') {
          this._updateConnStatus('connected', { transport });
        }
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

    const presetButtons = CAMERA_LENS_PRESETS.map(
      (p) =>
        `<button type="button" class="preset-chip ${this.optics.presetId === p.id ? 'active' : ''}" data-lens-preset="${p.id}">${p.label}</button>`
    ).join('');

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
            <div class="status-pill ${hasInitialRoom ? '' : 'hidden'}" id="gate-conn-pill">
              <span class="status-dot dot-amber" id="gate-conn-dot"></span>
              <span id="gate-conn-text">Display (${(this.pairedRoom || '').toUpperCase()}) へ接続中...</span>
            </div>

            <ul class="gate-checklist">
              <li>Web Worker 非同期処理で滑らかに専用ArUcoマーカーを追跡</li>
              <li>近距離の魚眼・広角歪みは「光学調整」からリアルタイム補正可能</li>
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
            <button type="button" class="pill-btn" id="btn-cam-optics">光学調整</button>
            <button type="button" class="pill-btn" id="btn-rescan-qr">QR読取</button>
            <button type="button" class="pill-btn" id="btn-cam-debug">デバッグ</button>
          </div>
        </header>

        <!-- QR Scan Banner -->
        <div class="qr-scan-banner hidden" id="qr-scan-banner">
          <div class="scan-banner-inner">
            <span>DisplayのQRを枠内に映してください</span>
            <button type="button" class="btn-ghost-sm" id="btn-manual-room">ID入力</button>
            <button type="button" class="btn-ghost-sm hidden" id="btn-cancel-qr">閉じる</button>
          </div>
        </div>

        <!-- Calibration Toast -->
        <div class="toast hidden" id="camera-toast"></div>

        <!-- 1-Tap Optical / Fisheye & Angle Calibration Panel -->
        <aside class="optics-panel hidden" id="cam-optics-panel" aria-label="レンズ・魚眼歪み調整">
          <div class="debug-head">
            <span class="mono">OPTICAL / FISHEYE CALIBRATION</span>
            <button type="button" class="btn-ghost-sm" id="btn-reset-optics">初期化</button>
          </div>

          <div class="calib-meter mono">
            <div class="meter-cell">
              <span class="meter-k">左右角 YAW</span>
              <strong id="opt-yaw">--°</strong>
            </div>
            <div class="meter-cell">
              <span class="meter-k">上下角 PITCH</span>
              <strong id="opt-pitch">--°</strong>
            </div>
            <div class="meter-cell">
              <span class="meter-k">距離 Z</span>
              <strong id="opt-z">-- mm</strong>
            </div>
            <div class="meter-cell">
              <span class="meter-k">歪み誤差 RMSE</span>
              <strong id="opt-rmse">-- px</strong>
            </div>
          </div>

          <div class="preset-chips" id="lens-preset-chips">${presetButtons}</div>

          <div class="optics-sliders">
            <label class="debug-slider-label">
              <span>魚眼・広角歪み補正 (k1): <strong id="val-k1" class="mono">${this.optics.k1.toFixed(2)}</strong></span>
              <input type="range" id="range-k1" min="-0.20" max="0.55" step="0.01" value="${this.optics.k1}" />
              <span class="field-hint">近距離で端が丸く歪むときは＋方向へ上げ、RMSE が最小になる値に合わせます。</span>
            </label>

            <label class="debug-slider-label">
              <span>画角 / 焦点距離 (Focal): <strong id="val-focal" class="mono">${this.optics.focalScale.toFixed(2)}×</strong></span>
              <input type="range" id="range-focal" min="0.40" max="1.80" step="0.02" value="${this.optics.focalScale}" />
              <span class="field-hint">角度が大きく出すぎるときは値を上げ、超広角/マクロ時は下げてください。</span>
            </label>

            <label class="debug-slider-label hidden" id="hw-zoom-group">
              <span>カメラ光学ズーム: <strong id="val-hw-zoom" class="mono">${this.optics.hwZoom.toFixed(2)}×</strong></span>
              <input type="range" id="range-hw-zoom" min="1.0" max="3.0" step="0.1" value="${this.optics.hwZoom}" />
              <span class="field-hint">1.3×〜2.0× に少しズームすると近距離の魚眼歪みが激減します。</span>
            </label>
          </div>
        </aside>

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
            <div>YAW / PITCH</div><div id="cdbg-angle">-- / --</div>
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
      gateConnDot: q('gate-conn-dot'),
      gateConnText: q('gate-conn-text'),
      gateError: q('gate-error'),
      btnStartCamera: q('btn-start-camera'),
      topbar: q('camera-topbar'),
      trackDot: q('track-dot'),
      trackLabel: q('track-label'),
      camConnDot: q('cam-conn-dot'),
      camConnLabel: q('cam-conn-label'),
      btnWebxr: q('btn-webxr'),
      btnCamOptics: q('btn-cam-optics'),
      btnRescanQr: q('btn-rescan-qr'),
      btnCamDebug: q('btn-cam-debug'),
      qrScanBanner: q('qr-scan-banner'),
      btnManualRoom: q('btn-manual-room'),
      btnCancelQr: q('btn-cancel-qr'),
      toast: q('camera-toast'),
      opticsPanel: q('cam-optics-panel'),
      btnResetOptics: q('btn-reset-optics'),
      presetChips: q('lens-preset-chips'),
      optYaw: q('opt-yaw'),
      optPitch: q('opt-pitch'),
      optZ: q('opt-z'),
      optRmse: q('opt-rmse'),
      rangeK1: q('range-k1'),
      valK1: q('val-k1'),
      rangeFocal: q('range-focal'),
      valFocal: q('val-focal'),
      hwZoomGroup: q('hw-zoom-group'),
      rangeHwZoom: q('range-hw-zoom'),
      valHwZoom: q('val-hw-zoom'),
      debugPanel: q('cam-debug-panel'),
      imuBadge: q('imu-badge'),
      cdbgFps: q('cdbg-fps'),
      cdbgRtt: q('cdbg-rtt'),
      cdbgMode: q('cdbg-mode'),
      cdbgMarkers: q('cdbg-markers'),
      cdbgRmse: q('cdbg-rmse'),
      cdbgAngle: q('cdbg-angle'),
      cdbgX: q('cdbg-x'),
      cdbgY: q('cdbg-y'),
      cdbgZ: q('cdbg-z'),
      cdbgSession: q('cdbg-session'),
      selectVisionRes: q('select-vision-res'),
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

    this.els.btnCamOptics.addEventListener('click', () => {
      this.opticsOpen = !this.opticsOpen;
      if (this.opticsOpen && this.debugOpen) {
        this.debugOpen = false;
        this.els.debugPanel.classList.add('hidden');
        this.els.btnCamDebug.classList.remove('active');
      }
      this.els.opticsPanel.classList.toggle('hidden', !this.opticsOpen);
      this.els.btnCamOptics.classList.toggle('active', this.opticsOpen);
    });

    this.els.btnCamDebug.addEventListener('click', () => {
      this.debugOpen = !this.debugOpen;
      if (this.debugOpen && this.opticsOpen) {
        this.opticsOpen = false;
        this.els.opticsPanel.classList.add('hidden');
        this.els.btnCamOptics.classList.remove('active');
      }
      this.els.debugPanel.classList.toggle('hidden', !this.debugOpen);
      this.els.btnCamDebug.classList.toggle('active', this.debugOpen);
    });

    // Lens preset chips
    this.els.presetChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-lens-preset]');
      if (!btn) return;
      const preset = CAMERA_LENS_PRESETS.find((p) => p.id === btn.dataset.lensPreset);
      if (!preset) return;
      this.optics.presetId = preset.id;
      this.optics.focalScale = preset.focalScale;
      this.optics.k1 = preset.k1;
      this._syncOpticsUi();
      this._saveOptics();
      this._pushOpticsToWorker();
      this._showToast(`レンズ設定: ${preset.label} (Focal ${preset.focalScale}× / k1 ${preset.k1})`);
    });

    this.els.btnResetOptics.addEventListener('click', () => {
      this.optics = { ...DEFAULT_OPTICS };
      this._syncOpticsUi();
      this._applyHardwareZoom(1.0);
      this._saveOptics();
      this._pushOpticsToWorker();
      this._showToast('光学補正を初期値にリセットしました');
    });

    this.els.rangeK1.addEventListener('input', (e) => {
      this.optics.presetId = 'custom';
      this.optics.k1 = Number(e.target.value);
      this._syncOpticsUi();
      this._saveOptics();
      this._pushOpticsToWorker();
    });

    this.els.rangeFocal.addEventListener('input', (e) => {
      this.optics.presetId = 'custom';
      this.optics.focalScale = Number(e.target.value);
      this._syncOpticsUi();
      this._saveOptics();
      this._pushOpticsToWorker();
    });

    this.els.rangeHwZoom.addEventListener('input', (e) => {
      const z = Number(e.target.value);
      this._applyHardwareZoom(z);
    });

    this.els.btnRescanQr.addEventListener('click', () => {
      this._setQrScanning(!this.qrScanning);
      this._drawPreviewHud(this.lastResult, this.lastVisionW, this.lastVisionH);
    });

    this.els.btnManualRoom.addEventListener('click', () => {
      const input = window.prompt(
        'Display 画面に表示されている 6文字の ROOM ID を入力してください:',
        this.pairedRoom ? this.pairedRoom.toUpperCase() : ''
      );
      if (!input) return;
      const room = input.trim().toLowerCase();
      if (room.length < 3) {
        this._showToast('ROOM ID が短すぎます');
        return;
      }
      this.pairedRoom = room;
      this._setQrScanning(false);
      this._refreshSessionLabels();
      this.client.connect(this.pairedRoom, this.pairedMset);
      this._showToast(`Room ${this.pairedRoom.toUpperCase()} へ接続中...`);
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

  _syncOpticsUi() {
    this.els.rangeK1.value = String(this.optics.k1);
    this.els.valK1.textContent = this.optics.k1.toFixed(2);
    this.els.rangeFocal.value = String(this.optics.focalScale);
    this.els.valFocal.textContent = `${this.optics.focalScale.toFixed(2)}×`;
    this.els.valHwZoom.textContent = `${this.optics.hwZoom.toFixed(2)}×`;

    const chips = this.els.presetChips.querySelectorAll('[data-lens-preset]');
    chips.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.lensPreset === this.optics.presetId);
    });
  }

  async _applyHardwareZoom(zoomVal) {
    if (!this.videoTrack || !this.hwZoomCaps) return;
    const clamped = Math.max(this.hwZoomCaps.min, Math.min(this.hwZoomCaps.max, zoomVal));
    this.optics.hwZoom = clamped;
    this.els.rangeHwZoom.value = String(clamped);
    this.els.valHwZoom.textContent = `${clamped.toFixed(2)}×`;
    this._saveOptics();
    this._pushOpticsToWorker();
    try {
      await this.videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
    } catch {
      // Some browsers reject rapid zoom updates; ignore safely
    }
  }

  async _handleStartGesture() {
    this.els.btnStartCamera.disabled = true;
    this.els.btnStartCamera.textContent = 'カメラを起動中...';
    this.els.gateError.classList.add('hidden');

    const imuGranted = await this.imuBridge.requestPermissions();
    this.els.imuBadge.textContent = imuGranted ? 'IMU ON' : 'IMU OFF';
    this.els.imuBadge.classList.toggle('badge-ok', imuGranted);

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
      this.videoTrack = track || null;

      // Detect hardware optical/digital zoom capability (great for eliminating close-up fisheye!)
      const caps = track?.getCapabilities?.();
      if (caps && caps.zoom && caps.zoom.max > caps.zoom.min) {
        this.hwZoomCaps = {
          min: caps.zoom.min,
          max: Math.min(4.0, caps.zoom.max),
          step: caps.zoom.step || 0.1,
        };
        this.els.rangeHwZoom.min = String(this.hwZoomCaps.min);
        this.els.rangeHwZoom.max = String(this.hwZoomCaps.max);
        this.els.rangeHwZoom.step = String(Math.max(0.05, this.hwZoomCaps.step));
        this.els.hwZoomGroup.classList.remove('hidden');

        const currentZoom = track.getSettings?.()?.zoom || 1.0;
        const targetZoom = Math.max(
          this.hwZoomCaps.min,
          Math.min(this.hwZoomCaps.max, this.optics.hwZoom || currentZoom)
        );
        await this._applyHardwareZoom(targetZoom);
      } else {
        this.optics.hwZoom = 1.0;
        this._pushOpticsToWorker();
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

  _updateConnStatus(status, meta) {
    const transportTag =
      meta?.transport === 'p2p' || this.client?.transport === 'p2p'
        ? 'P2P'
        : meta?.transport === 'wss' || this.client?.transport === 'wss'
          ? 'WSS'
          : '';
    const map = {
      idle: { text: '未接続', dot: 'dot-amber' },
      connecting: { text: `接続中 (${(this.pairedRoom || '').toUpperCase()})`, dot: 'dot-amber' },
      reconnecting: { text: '再接続中...', dot: 'dot-amber' },
      peer_unavailable: { text: 'Display待機確認', dot: 'dot-red' },
      connected: {
        text: `同期中 (${(this.pairedRoom || '').toUpperCase()}${transportTag ? '·' + transportTag : ''})`,
        dot: 'dot-green',
      },
      error: { text: '通信エラー', dot: 'dot-red' },
    };
    const info = map[status] || map.idle;
    this.els.camConnLabel.textContent = info.text;
    this.els.camConnDot.className = `status-dot ${info.dot}`;

    if (this.els.gateConnDot && this.els.gateConnText) {
      this.els.gateConnDot.className = `status-dot ${info.dot}`;
      this.els.gateConnText.textContent =
        status === 'connected'
          ? `Display (${(this.pairedRoom || '').toUpperCase()}) と同期完了！ボタンを押して開始`
          : info.text;
    }

    if (status === 'peer_unavailable') {
      this._showToast('Display側が見つかりません。Display画面を開いた状態で再試行します');
    } else if (status === 'connected') {
      this._showToast(`Display (${(this.pairedRoom || '').toUpperCase()}) と同期しました！`);
    }
  }

  _syncHudCanvasSize() {
    const rect = this.els.stage.getBoundingClientRect();
    this.els.hudCanvas.width = Math.max(1, Math.round(rect.width));
    this.els.hudCanvas.height = Math.max(1, Math.round(rect.height));
  }

  _dispatchQrScan(video, now) {
    if (this.qrScanBusy || !this.worker) return;
    if (now - this._lastQrTickMs < 150) return;
    this._lastQrTickMs = now;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    // Engine 1: Native hardware BarcodeDetector (Android Chrome / supported browsers)
    if (this.barcodeDetector) {
      this.qrScanBusy = true;
      this.barcodeDetector
        .detect(video)
        .then((codes) => {
          if (!this.qrScanning) {
            this.qrScanBusy = false;
            return;
          }
          const hit = codes && codes.find((c) => c.rawValue);
          if (hit) {
            const pts = hit.cornerPoints;
            const loc =
              pts && pts.length >= 4
                ? {
                    topLeftCorner: pts[0],
                    topRightCorner: pts[1],
                    bottomRightCorner: pts[2],
                    bottomLeftCorner: pts[3],
                  }
                : null;
            this.worker?.postMessage({
              type: 'qr_calibrate',
              rawData: hit.rawValue,
              location: loc,
              fullW: vw,
              fullH: vh,
              baseHref: window.location.href,
              nowMs: performance.now(),
            });
          } else {
            // Also fallback to high-res jsQR pass if native detector missed on glare
            this.qrScanBusy = false;
            this._sendHighResJsQrPass(video, now);
          }
        })
        .catch(() => {
          this.barcodeDetector = null;
          this.qrScanBusy = false;
          this._sendHighResJsQrPass(video, now);
        });
      return;
    }

    // Engine 2: High-res jsQR in worker (iOS Safari + all browsers)
    this._sendHighResJsQrPass(video, now);
  }

  _sendHighResJsQrPass(video, now) {
    if (this.qrScanBusy || !this.worker) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return;

    // Alternate between crisp 560x560 center square crop (huge pixels/module!) and full-frame scan
    this._qrScanFlip = !this._qrScanFlip;
    let sx = 0, sy = 0, sw = vw, sh = vh;
    let outW, outH, crop;

    if (this._qrScanFlip) {
      const side = Math.round(Math.min(vw, vh) * 0.72);
      sx = Math.round((vw - side) * 0.5);
      sy = Math.round((vh - side) * 0.5);
      sw = side;
      sh = side;
      outW = Math.min(560, side);
      outH = outW;
      crop = { sx, sy, sw, sh };
    } else {
      const scale = Math.min(1, 640 / Math.max(vw, vh));
      outW = Math.round(vw * scale);
      outH = Math.round(vh * scale);
      crop = null;
    }

    if (this.qrCanvas.width !== outW || this.qrCanvas.height !== outH) {
      this.qrCanvas.width = outW;
      this.qrCanvas.height = outH;
    }
    this.qrCtx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH);
    const img = this.qrCtx.getImageData(0, 0, outW, outH);
    const buffer = img.data.buffer;

    this.qrScanBusy = true;
    this.worker.postMessage(
      {
        type: 'qr_scan',
        buffer,
        width: outW,
        height: outH,
        crop,
        fullW: vw,
        fullH: vh,
        baseHref: window.location.href,
        nowMs: now,
      },
      [buffer]
    );
  }

  _startFramePump() {
    const pump = (now) => {
      if (!this.running) return;
      this._rafId = requestAnimationFrame(pump);

      if (this.imuBridge.imuActive && now - this._lastImuForwardMs >= 30) {
        this._lastImuForwardMs = now;
        this.worker?.postMessage({
          type: 'imu',
          nowMs: now,
          gyro: { ...this.imuBridge.gyroRadPerSec },
          accel: { ...this.imuBridge.linearAccel },
        });
      }

      const video = this.els.video;
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

      // Keep reticle visible cleanly while scanning for QR
      if (this.qrScanning) {
        this._dispatchQrScan(video, now);
        // While unpaired & scanning QR, skip ArUco work so 100% CPU goes to instant QR decode!
        if (!this.pairedRoom) {
          this._drawPreviewHud(null, video.videoWidth, video.videoHeight);
          return;
        }
      }

      if (this.workerBusy || !this.worker) return;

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
          nowMs: now,
          xrFallback,
        },
        [buffer]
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

  _updateOpticsMeter(result) {
    if (!this.opticsOpen || !result) return;
    const yaw = result.yawDeg != null ? `${result.yawDeg >= 0 ? '+' : ''}${result.yawDeg.toFixed(1)}°` : '--°';
    const pitch = result.pitchDeg != null ? `${result.pitchDeg >= 0 ? '+' : ''}${result.pitchDeg.toFixed(1)}°` : '--°';
    this.els.optYaw.textContent = yaw;
    this.els.optPitch.textContent = pitch;
    this.els.optZ.textContent = result.pos ? `${Math.round(result.pos.z)} mm` : '-- mm';
    if (result.rmsePx != null) {
      this.els.optRmse.textContent = `${result.rmsePx.toFixed(2)} px`;
      this.els.optRmse.style.color = result.rmsePx < 1.0 ? '#4ade80' : result.rmsePx < 2.2 ? '#fbbf24' : '#f87171';
    } else {
      this.els.optRmse.textContent = '-- px';
      this.els.optRmse.style.color = '';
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

    const qrFlashActive = performance.now() < this.qrFlashUntilMs;
    if (this.qrScanning || qrFlashActive) {
      const size = Math.min(cw, ch) * 0.62;
      const rx = (cw - size) * 0.5;
      const ry = (ch - size) * 0.5;
      const len = size * 0.14;

      ctx.strokeStyle = qrFlashActive ? '#22c55e' : '#38bdf8';
      ctx.lineWidth = qrFlashActive ? 4.5 : 3;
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
    if (result.yawDeg != null && result.pitchDeg != null) {
      this.els.cdbgAngle.textContent = `${result.yawDeg.toFixed(0)}° / ${result.pitchDeg.toFixed(0)}°`;
    }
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
