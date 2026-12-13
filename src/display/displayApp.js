/**
 * Display Mode Controller:
 * - Hosts Off-Axis 3D Three.js scene + 4-corner session-unique ArUco overlay
 * - Generates unique roomId + mset and renders pairing QR code
 * - Accepts WebRTC P2P pose packets and broadcasts physical display config
 * - Supports Screen Wake Lock, .glb/.gltf drag-and-drop, presets, mouse preview, and debug HUD
 */

import QRCode from 'qrcode';
import {
  computeViewportMm,
  DEFAULT_CAMERA_POSE,
  DEFAULT_DISPLAY_SETTINGS,
  generateMarkerSetId,
  generateRoomId,
  getMarkerIdsForSet,
  round1,
  SCREEN_PRESETS,
} from '../shared/config.js';
import { DisplayPeerHost } from '../shared/protocol.js';
import { WakeLockManager } from '../shared/wakelock.js';
import { OffAxisDisplayScene } from './offAxisScene.js';
import { MarkerOverlay } from './markerOverlay.js';

const STORAGE_KEY = 'spatial-window-display-settings-v2';

export class DisplayApp {
  constructor(rootEl) {
    this.root = rootEl;
    this.settings = this._loadSettings();
    this.roomId = generateRoomId(6);
    this.mset = generateMarkerSetId();

    this.connectionStatus = 'initializing';
    this.trackingMode = 'idle';
    this.markerCount = 0;
    this.rttMs = null;
    this.lastPoseMm = { ...DEFAULT_CAMERA_POSE };
    this.pointerPreviewEnabled = false;
    this.qrModalOpen = true;
    this.settingsOpen = false;
    this.debugOpen = false;
    this.hudHidden = false;

    this._renderShell();
    this._bindElements();

    this.scene3d = new OffAxisDisplayScene(this.els.canvas);
    this.scene3d.setScenePreset(this.settings.scenePreset || 'diorama');
    this.scene3d.setParallaxGain(this.settings.parallaxGain ?? 1.0);
    this.scene3d.setCloseUpCorrection({
      zScale: this.settings.zScale ?? 1.0,
      minZMm: this.settings.minZMm ?? 130,
    });
    this.markerOverlay = new MarkerOverlay(this.els.markerLayer);
    this.wakeLock = new WakeLockManager((active) => {
      this.els.wakeBadge.textContent = active ? 'WakeLock ON' : 'WakeLock OFF';
      this.els.wakeBadge.classList.toggle('badge-ok', active);
    });

    this._bindEvents();
    this._syncPhysicalDimensions();
    this.scene3d.start();
    this._startHost();
    this._startDebugTicker();
  }

  _loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        return { ...DEFAULT_DISPLAY_SETTINGS, ...JSON.parse(raw) };
      }
    } catch {
      // ignore storage errors
    }
    return { ...DEFAULT_DISPLAY_SETTINGS };
  }

  _saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // ignore
    }
  }

  _getCurrentPresetDims() {
    if (this.settings.presetId === 'custom') {
      return {
        shortMm: Number(this.settings.customShortMm) || 65,
        longMm: Number(this.settings.customLongMm) || 140,
      };
    }
    const found = SCREEN_PRESETS.find((p) => p.id === this.settings.presetId) || SCREEN_PRESETS[0];
    return { shortMm: found.shortMm, longMm: found.longMm };
  }

  _getPhysicalConfig() {
    const { shortMm, longMm } = this._getCurrentPresetDims();
    const { widthMm, heightMm } = computeViewportMm(
      shortMm,
      longMm,
      window.innerWidth,
      window.innerHeight
    );
    const minSideMm = Math.min(widthMm, heightMm);
    // QR canvas physical size rendered inside the pairing card
    const qrSizeMm = round1(Math.min(Math.max(minSideMm * 0.58, 34), 92));
    return {
      widthMm,
      heightMm,
      markerSizeMm: Number(this.settings.markerSizeMm),
      markerMarginMm: Number(this.settings.markerMarginMm),
      markerContrast: Number(this.settings.markerContrast),
      markersVisible: Boolean(this.settings.markersVisible),
      mset: this.mset,
      qrSizeMm,
    };
  }

  _buildPairingUrl(cfg) {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('mode', 'camera');
    url.searchParams.set('room', this.roomId);
    url.searchParams.set('mset', String(this.mset));
    url.searchParams.set('w', String(cfg.widthMm));
    url.searchParams.set('h', String(cfg.heightMm));
    return url.toString();
  }

  _renderShell() {
    const presetOptions = SCREEN_PRESETS.map(
      (p) =>
        `<option value="${p.id}" ${p.id === this.settings.presetId ? 'selected' : ''}>${p.label}</option>`
    ).join('');

    this.root.innerHTML = `
      <div class="display-stage" id="display-stage">
        <canvas id="display-canvas" class="display-canvas"></canvas>
        <div id="aruco-layer" class="aruco-layer" aria-hidden="true"></div>

        <!-- Subtle Top Floating Controls -->
        <header class="display-topbar" id="display-topbar">
          <div class="topbar-group">
            <a class="icon-btn" href="./" title="モード選択へ戻る" aria-label="戻る">←</a>
            <div class="status-pill" id="display-conn-pill">
              <span class="status-dot dot-amber" id="display-conn-dot"></span>
              <span id="display-conn-text">接続待機中</span>
            </div>
          </div>
          <div class="topbar-group">
            <button type="button" class="pill-btn" id="btn-toggle-qr">QR接続</button>
            <button type="button" class="pill-btn" id="btn-toggle-settings">設定</button>
            <button type="button" class="pill-btn" id="btn-toggle-debug">デバッグ</button>
            <button type="button" class="icon-btn" id="btn-fullscreen" title="全画面表示">⛶</button>
            <button type="button" class="icon-btn" id="btn-hide-hud" title="UIを隠す（撮影モード）">◉</button>
          </div>
        </header>

        <!-- Minimal restore button when HUD is hidden for clean filming -->
        <button type="button" class="hud-restore-btn hidden" id="btn-restore-hud" title="UIを表示">
          UI
        </button>

        <!-- QR Pairing Card (auto-hides on Camera connect) -->
        <section class="qr-overlay" id="qr-overlay" aria-label="ペアリングQRコード">
          <div class="qr-card">
            <div class="qr-card-head">
              <div>
                <div class="eyebrow">DISPLAY MODE · PAIR CAMERA</div>
                <h2>カメラ端末でスキャン</h2>
              </div>
              <button type="button" class="icon-btn" id="btn-close-qr" aria-label="閉じる">✕</button>
            </div>

            <div class="qr-frame" id="qr-frame">
              <canvas id="qr-canvas"></canvas>
            </div>

            <div class="qr-meta">
              <div class="meta-chip">
                <span class="meta-label">ROOM</span>
                <strong id="qr-room-id" class="mono"></strong>
              </div>
              <div class="meta-chip">
                <span class="meta-label">ARUCO SET</span>
                <strong id="qr-marker-ids" class="mono"></strong>
              </div>
              <div class="meta-chip">
                <span class="meta-label">SIZE</span>
                <strong id="qr-size-label" class="mono"></strong>
              </div>
            </div>

            <p class="qr-hint">
              標準カメラまたはカメラモード内のスキャナで読み取ると、QRの4隅から初期位置を自動キャリブレーションして1対1接続します。
            </p>

            <div class="qr-actions">
              <button type="button" class="btn-secondary" id="btn-copy-link">カメラURLコピー</button>
              <button type="button" class="btn-secondary" id="btn-new-room">新規セッション</button>
              <button type="button" class="btn-primary" id="btn-preview-3d">マウス/指で3D確認</button>
            </div>
          </div>
        </section>

        <!-- Settings Drawer -->
        <aside class="side-drawer hidden" id="display-settings-drawer" aria-label="ディスプレイ設定">
          <div class="drawer-head">
            <h3>ディスプレイ設定</h3>
            <button type="button" class="icon-btn" id="btn-close-settings">✕</button>
          </div>

          <div class="drawer-body">
            <div class="form-group">
              <label for="select-screen-preset">画面の物理サイズ（重要）</label>
              <select id="select-screen-preset">${presetOptions}</select>
              <span class="field-hint" id="physical-size-readout"></span>
            </div>

            <div class="form-row ${this.settings.presetId === 'custom' ? '' : 'hidden'}" id="custom-size-row">
              <div class="form-group">
                <label for="input-short-mm">短辺 (mm)</label>
                <input type="number" id="input-short-mm" min="35" max="600" step="0.5" value="${this.settings.customShortMm}" />
              </div>
              <div class="form-group">
                <label for="input-long-mm">長辺 (mm)</label>
                <input type="number" id="input-long-mm" min="50" max="1000" step="0.5" value="${this.settings.customLongMm}" />
              </div>
            </div>

            <hr class="divider" />

            <div class="form-group">
              <label for="select-scene">3Dシーン（静止・固定）</label>
              <select id="select-scene">
                <option value="diorama" ${this.settings.scenePreset === 'diorama' ? 'selected' : ''}>Spatial Targets（奥行き・飛び出し強調）</option>
                <option value="gyro" ${this.settings.scenePreset === 'gyro' ? 'selected' : ''}>Kinetic Gyro（静止）</option>
                <option value="terrarium" ${this.settings.scenePreset === 'terrarium' ? 'selected' : ''}>Layered Depth Monoliths（静止）</option>
                <option value="custom" ${this.settings.scenePreset === 'custom' ? 'selected' : ''}>カスタム GLB / GLTF</option>
              </select>
            </div>

            <div class="form-group">
              <label for="range-parallax-gain">奥行き・視差ゲイン: <span id="val-parallax-gain" class="mono">${Number(this.settings.parallaxGain ?? 1.0).toFixed(2)}×</span></label>
              <input type="range" id="range-parallax-gain" min="0.6" max="1.6" step="0.05" value="${Number(this.settings.parallaxGain ?? 1.0)}" />
              <span class="field-hint">1.00× が物理実寸。上げると手前・奥の立体感がさらに強まります。</span>
            </div>

            <div class="form-group">
              <label for="range-z-scale">近距離の魚眼軽減（距離倍率）: <span id="val-z-scale" class="mono">${Number(this.settings.zScale ?? 1.0).toFixed(2)}×</span></label>
              <input type="range" id="range-z-scale" min="0.7" max="2.0" step="0.05" value="${Number(this.settings.zScale ?? 1.0)}" />
              <span class="field-hint">近くで撮って画面が魚眼っぽく伸びる場合は 1.2×〜1.5× に上げてください。</span>
            </div>

            <div class="form-group">
              <label for="range-min-z">最小仮想距離 (Min Z): <span id="val-min-z" class="mono">${Math.round(this.settings.minZMm ?? 130)} mm</span></label>
              <input type="range" id="range-min-z" min="80" max="280" step="10" value="${Math.round(this.settings.minZMm ?? 130)}" />
            </div>

            <div class="form-group">
              <label class="file-drop-label" for="input-glb-file" id="glb-drop-zone">
                <span>.glb / .gltf モデルを読み込む（ドロップ可）</span>
                <input type="file" id="input-glb-file" accept=".glb,.gltf" hidden />
              </label>
              <span class="field-hint" id="glb-status"></span>
            </div>

            <hr class="divider" />

            <div class="form-group">
              <div class="toggle-row">
                <label for="toggle-markers">四隅ArUcoマーカー表示</label>
                <input type="checkbox" id="toggle-markers" ${this.settings.markersVisible ? 'checked' : ''} />
              </div>
            </div>

            <div class="form-group">
              <label for="range-marker-size">マーカーサイズ: <span id="val-marker-size" class="mono">${this.settings.markerSizeMm} mm</span></label>
              <input type="range" id="range-marker-size" min="8" max="24" step="0.5" value="${this.settings.markerSizeMm}" />
            </div>

            <div class="form-group">
              <label for="range-marker-contrast">マーカーコントラスト: <span id="val-marker-contrast" class="mono">${Math.round(this.settings.markerContrast * 100)}%</span></label>
              <input type="range" id="range-marker-contrast" min="0.35" max="1" step="0.05" value="${this.settings.markerContrast}" />
            </div>

            <div class="form-group">
              <div class="toggle-row">
                <label for="toggle-pointer-preview">タッチ/マウスで視点テスト</label>
                <input type="checkbox" id="toggle-pointer-preview" />
              </div>
              <span class="field-hint">カメラ未接続時でも画面ドラッグで非対称投影を確認できます。</span>
            </div>
          </div>
        </aside>

        <!-- Collapsible Debug HUD -->
        <aside class="debug-panel hidden" id="display-debug-panel">
          <div class="debug-head">
            <span class="mono">DISPLAY TELEMETRY</span>
            <span class="badge" id="wake-badge">WakeLock OFF</span>
          </div>
          <div class="debug-grid mono">
            <div>FPS</div><div id="dbg-fps">--</div>
            <div>RTT</div><div id="dbg-rtt">-- ms</div>
            <div>MODE</div><div id="dbg-mode">idle</div>
            <div>MARKERS</div><div id="dbg-markers">0 / 4</div>
            <div>EYE X</div><div id="dbg-x">0.0 mm</div>
            <div>EYE Y</div><div id="dbg-y">0.0 mm</div>
            <div>EYE Z</div><div id="dbg-z">420.0 mm</div>
            <div>ROOM</div><div id="dbg-room">--</div>
          </div>
        </aside>

        <!-- Drag & Drop Overlay for .glb/.gltf -->
        <div class="drop-curtain hidden" id="drop-curtain">
          <div class="drop-curtain-box">.glb / .gltf ファイルをドロップして3D表示</div>
        </div>
      </div>
    `;
  }

  _bindElements() {
    const q = (id) => this.root.querySelector(`#${id}`);
    this.els = {
      stage: q('display-stage'),
      canvas: q('display-canvas'),
      markerLayer: q('aruco-layer'),
      topbar: q('display-topbar'),
      connDot: q('display-conn-dot'),
      connText: q('display-conn-text'),
      btnToggleQr: q('btn-toggle-qr'),
      btnToggleSettings: q('btn-toggle-settings'),
      btnToggleDebug: q('btn-toggle-debug'),
      btnFullscreen: q('btn-fullscreen'),
      btnHideHud: q('btn-hide-hud'),
      btnRestoreHud: q('btn-restore-hud'),
      qrOverlay: q('qr-overlay'),
      qrFrame: q('qr-frame'),
      qrCanvas: q('qr-canvas'),
      qrRoomId: q('qr-room-id'),
      qrMarkerIds: q('qr-marker-ids'),
      qrSizeLabel: q('qr-size-label'),
      btnCloseQr: q('btn-close-qr'),
      btnCopyLink: q('btn-copy-link'),
      btnNewRoom: q('btn-new-room'),
      btnPreview3d: q('btn-preview-3d'),
      settingsDrawer: q('display-settings-drawer'),
      btnCloseSettings: q('btn-close-settings'),
      selectScreenPreset: q('select-screen-preset'),
      physicalSizeReadout: q('physical-size-readout'),
      customSizeRow: q('custom-size-row'),
      inputShortMm: q('input-short-mm'),
      inputLongMm: q('input-long-mm'),
      selectScene: q('select-scene'),
      rangeParallaxGain: q('range-parallax-gain'),
      valParallaxGain: q('val-parallax-gain'),
      rangeZScale: q('range-z-scale'),
      valZScale: q('val-z-scale'),
      rangeMinZ: q('range-min-z'),
      valMinZ: q('val-min-z'),
      inputGlbFile: q('input-glb-file'),
      glbStatus: q('glb-status'),
      toggleMarkers: q('toggle-markers'),
      rangeMarkerSize: q('range-marker-size'),
      valMarkerSize: q('val-marker-size'),
      rangeMarkerContrast: q('range-marker-contrast'),
      valMarkerContrast: q('val-marker-contrast'),
      togglePointerPreview: q('toggle-pointer-preview'),
      debugPanel: q('display-debug-panel'),
      wakeBadge: q('wake-badge'),
      dbgFps: q('dbg-fps'),
      dbgRtt: q('dbg-rtt'),
      dbgMode: q('dbg-mode'),
      dbgMarkers: q('dbg-markers'),
      dbgX: q('dbg-x'),
      dbgY: q('dbg-y'),
      dbgZ: q('dbg-z'),
      dbgRoom: q('dbg-room'),
      dropCurtain: q('drop-curtain'),
    };
  }

  _bindEvents() {
    // Enable WakeLock automatically on first user gesture
    const ensureWakeLock = () => {
      if (!this.wakeLock.isActive) {
        this.wakeLock.enable();
      }
    };
    window.addEventListener('pointerdown', ensureWakeLock, { once: true });

    window.addEventListener('resize', () => this._syncPhysicalDimensions());
    window.addEventListener('orientationchange', () => {
      setTimeout(() => this._syncPhysicalDimensions(), 150);
    });

    this.els.btnToggleQr.addEventListener('click', () => this._setQrOpen(!this.qrModalOpen));
    this.els.btnCloseQr.addEventListener('click', () => this._setQrOpen(false));
    this.els.btnToggleSettings.addEventListener('click', () => this._setSettingsOpen(!this.settingsOpen));
    this.els.btnCloseSettings.addEventListener('click', () => this._setSettingsOpen(false));
    this.els.btnToggleDebug.addEventListener('click', () => {
      this.debugOpen = !this.debugOpen;
      this.els.debugPanel.classList.toggle('hidden', !this.debugOpen);
      this.els.btnToggleDebug.classList.toggle('active', this.debugOpen);
    });

    this.els.btnHideHud.addEventListener('click', () => this._setHudHidden(true));
    this.els.btnRestoreHud.addEventListener('click', () => this._setHudHidden(false));

    this.els.btnFullscreen.addEventListener('click', async () => {
      ensureWakeLock();
      try {
        if (!document.fullscreenElement) {
          await document.documentElement.requestFullscreen?.();
        } else {
          await document.exitFullscreen?.();
        }
      } catch {
        // iOS Safari may not support Fullscreen API on non-video elements
      }
    });

    this.els.btnCopyLink.addEventListener('click', async () => {
      const cfg = this._getPhysicalConfig();
      const url = this._buildPairingUrl(cfg);
      try {
        await navigator.clipboard.writeText(url);
        this.els.btnCopyLink.textContent = 'コピーしました ✓';
        setTimeout(() => (this.els.btnCopyLink.textContent = 'カメラURLコピー'), 1600);
      } catch {
        window.prompt('カメラ側で開くURL:', url);
      }
    });

    this.els.btnNewRoom.addEventListener('click', () => {
      this.roomId = generateRoomId(6);
      this.mset = generateMarkerSetId();
      this._startHost();
      this._syncPhysicalDimensions();
    });

    this.els.btnPreview3d.addEventListener('click', () => {
      ensureWakeLock();
      this._setQrOpen(false);
      this.pointerPreviewEnabled = true;
      this.els.togglePointerPreview.checked = true;
    });

    // Screen preset & custom dimensions
    this.els.selectScreenPreset.addEventListener('change', (e) => {
      this.settings.presetId = e.target.value;
      this.els.customSizeRow.classList.toggle('hidden', this.settings.presetId !== 'custom');
      this._saveSettings();
      this._syncPhysicalDimensions();
    });

    const onCustomMmChange = () => {
      this.settings.customShortMm = Number(this.els.inputShortMm.value) || 65;
      this.settings.customLongMm = Number(this.els.inputLongMm.value) || 140;
      this._saveSettings();
      this._syncPhysicalDimensions();
    };
    this.els.inputShortMm.addEventListener('input', onCustomMmChange);
    this.els.inputLongMm.addEventListener('input', onCustomMmChange);

    // Scene & GLB loader
    this.els.selectScene.addEventListener('change', (e) => {
      this.settings.scenePreset = e.target.value;
      this._saveSettings();
      this.scene3d.setScenePreset(this.settings.scenePreset);
    });

    this.els.rangeParallaxGain.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.settings.parallaxGain = val;
      this.els.valParallaxGain.textContent = `${val.toFixed(2)}×`;
      this._saveSettings();
      this.scene3d.setParallaxGain(val);
    });

    this.els.rangeZScale.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.settings.zScale = val;
      this.els.valZScale.textContent = `${val.toFixed(2)}×`;
      this._saveSettings();
      this.scene3d.setCloseUpCorrection({ zScale: val });
    });

    this.els.rangeMinZ.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      this.settings.minZMm = val;
      this.els.valMinZ.textContent = `${Math.round(val)} mm`;
      this._saveSettings();
      this.scene3d.setCloseUpCorrection({ minZMm: val });
    });

    this.els.inputGlbFile.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (file) await this._handleGltfFile(file);
    });

    // Drag-and-drop .glb/.gltf anywhere on Display
    let dragCounter = 0;
    this.els.stage.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      this.els.dropCurtain.classList.remove('hidden');
    });
    this.els.stage.addEventListener('dragover', (e) => e.preventDefault());
    this.els.stage.addEventListener('dragleave', () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) this.els.dropCurtain.classList.add('hidden');
    });
    this.els.stage.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragCounter = 0;
      this.els.dropCurtain.classList.add('hidden');
      const file = e.dataTransfer?.files?.[0];
      if (file) await this._handleGltfFile(file);
    });

    // ArUco marker controls
    this.els.toggleMarkers.addEventListener('change', (e) => {
      this.settings.markersVisible = e.target.checked;
      this._saveSettings();
      this._syncPhysicalDimensions();
    });

    this.els.rangeMarkerSize.addEventListener('input', (e) => {
      this.settings.markerSizeMm = Number(e.target.value);
      this.els.valMarkerSize.textContent = `${this.settings.markerSizeMm} mm`;
      this._saveSettings();
      this._syncPhysicalDimensions();
    });

    this.els.rangeMarkerContrast.addEventListener('input', (e) => {
      this.settings.markerContrast = Number(e.target.value);
      this.els.valMarkerContrast.textContent = `${Math.round(this.settings.markerContrast * 100)}%`;
      this._saveSettings();
      this._syncPhysicalDimensions();
    });

    this.els.togglePointerPreview.addEventListener('change', (e) => {
      this.pointerPreviewEnabled = e.target.checked;
    });

    // Interactive pointer parallax preview (great for desktop testing or solo demo)
    const updatePointerPose = (clientX, clientY) => {
      if (!this.pointerPreviewEnabled) return;
      const nx = (clientX / Math.max(1, window.innerWidth) - 0.5) * 2;  // -1..1
      const ny = -(clientY / Math.max(1, window.innerHeight) - 0.5) * 2; // -1..1
      const ex = nx * 220;
      const ey = ny * 180;
      const ez = 380;
      this.lastPoseMm = { x: ex, y: ey, z: ez };
      this.trackingMode = 'preview';
      this.scene3d.setEyePoseMm(ex, ey, ez);
    };

    this.els.canvas.addEventListener('pointermove', (e) => {
      if (this.pointerPreviewEnabled && (e.pointerType === 'mouse' || e.buttons > 0)) {
        updatePointerPose(e.clientX, e.clientY);
      }
    });
    this.els.canvas.addEventListener('pointerdown', (e) => {
      if (this.pointerPreviewEnabled) {
        updatePointerPose(e.clientX, e.clientY);
      }
    });
  }

  async _handleGltfFile(file) {
    if (!/\.(glb|gltf)$/i.test(file.name)) {
      this.els.glbStatus.textContent = '対応形式: .glb / .gltf のみです';
      return;
    }
    this.els.glbStatus.textContent = 'モデル読み込み中...';
    try {
      const info = await this.scene3d.loadCustomGltfFile(file);
      this.settings.scenePreset = 'custom';
      this.els.selectScene.value = 'custom';
      this.els.glbStatus.textContent = `読み込み完了: ${info.name}`;
      this._setQrOpen(false);
    } catch (err) {
      this.els.glbStatus.textContent = `読み込み失敗: ${err?.message || '形式エラー'}`;
    }
  }

  _setQrOpen(open) {
    this.qrModalOpen = open;
    this.els.qrOverlay.classList.toggle('hidden', !open);
    this.els.btnToggleQr.classList.toggle('active', open);
    if (open) {
      this._renderQrCode();
    }
  }

  _setSettingsOpen(open) {
    this.settingsOpen = open;
    this.els.settingsDrawer.classList.toggle('hidden', !open);
    this.els.btnToggleSettings.classList.toggle('active', open);
  }

  _setHudHidden(hidden) {
    this.hudHidden = hidden;
    this.els.topbar.classList.toggle('hidden', hidden);
    this.els.btnRestoreHud.classList.toggle('hidden', !hidden);
    if (hidden) {
      this._setQrOpen(false);
      this._setSettingsOpen(false);
      this.debugOpen = false;
      this.els.debugPanel.classList.add('hidden');
    }
  }

  _syncPhysicalDimensions() {
    const cfg = this._getPhysicalConfig();
    this.scene3d.setPhysicalSize(cfg.widthMm, cfg.heightMm);
    this.markerOverlay.update(cfg);

    this.els.physicalSizeReadout.textContent = `有効表示領域: ${cfg.widthMm} × ${cfg.heightMm} mm`;
    this.els.qrSizeLabel.textContent = `${cfg.widthMm}×${cfg.heightMm}mm`;
    this.els.qrRoomId.textContent = this.roomId.toUpperCase();
    const ids = getMarkerIdsForSet(this.mset);
    this.els.qrMarkerIds.textContent = `#${this.mset} (${ids[0]}–${ids[3]})`;
    this.els.dbgRoom.textContent = `${this.roomId} (set ${this.mset})`;

    if (this.qrModalOpen) {
      this._renderQrCode(cfg);
    }
    this.host?.sendConfig(cfg);
  }

  async _renderQrCode(cfg = this._getPhysicalConfig()) {
    const url = this._buildPairingUrl(cfg);
    // Size QR cleanly at 210..260px with low-density Level L & generous margin for effortless scanning
    const vw = window.innerWidth || 390;
    const pxPerMm = vw / Math.max(20, cfg.widthMm);
    const targetPx = Math.round(Math.min(Math.max(cfg.qrSizeMm * pxPerMm, 210), 260));

    try {
      await QRCode.toCanvas(this.els.qrCanvas, url, {
        width: targetPx,
        margin: 3,
        errorCorrectionLevel: 'L',
        color: {
          dark: '#000000',
          light: '#ffffff',
        },
      });
    } catch {
      // ignore render errors
    }
  }

  _startHost() {
    this.host?.destroy();
    const cfg = this._getPhysicalConfig();

    this.host = new DisplayPeerHost(this.roomId, {
      onStatus: (status, meta) => {
        this.connectionStatus = status;
        this._updateConnPill(status, meta);
        if (status === 'connected') {
          this.pointerPreviewEnabled = false;
          this.els.togglePointerPreview.checked = false;
          // Auto-hide QR modal as soon as Camera connects so 3D view + 4 corner markers are clear!
          this._setQrOpen(false);
          this.host.sendConfig(this._getPhysicalConfig());
        }
      },
      onTransport: (transport) => {
        if (this.connectionStatus === 'connected') {
          this._updateConnPill('connected', { transport });
        }
      },
      onRtt: (rtt) => {
        this.rttMs = rtt;
      },
      onCalibration: (calib) => {
        this.lastPoseMm = { x: calib.x, y: calib.y, z: calib.z };
        this.trackingMode = 'qr_calib';
        this.scene3d.setEyePoseMm(calib.x, calib.y, calib.z, true);
      },
      onPose: (msg) => {
        this.lastPoseMm = { x: msg.x, y: msg.y, z: msg.z };
        this.trackingMode = msg.m || 'marker';
        this.markerCount = msg.n ?? 0;
        this.scene3d.setEyePoseMm(msg.x, msg.y, msg.z);
      },
      onError: () => {
        this._updateConnPill('error');
      },
    });
    this.host.lastConfig = cfg;
    this.host.start();
  }

  _updateConnPill(status, meta) {
    const t = meta?.transport || this.host?.transport;
    const tag = t === 'p2p' ? ' (P2P)' : t === 'wss' ? ' (WSS)' : '';
    const map = {
      initializing: { text: '接続準備中...', dot: 'dot-amber' },
      waiting: { text: '接続待機中', dot: 'dot-amber' },
      reconnecting: { text: '再接続中...', dot: 'dot-amber' },
      connected: { text: `カメラ接続中${tag}`, dot: 'dot-green' },
      error: { text: '通信エラー', dot: 'dot-red' },
    };
    const info = map[status] || map.waiting;
    this.els.connText.textContent = info.text;
    this.els.connDot.className = `status-dot ${info.dot}`;
  }

  _startDebugTicker() {
    this._debugTimer = setInterval(() => {
      if (!this.debugOpen) return;
      this.els.dbgFps.textContent = `${this.scene3d.fps} fps`;
      this.els.dbgRtt.textContent = this.rttMs !== null ? `${Math.round(this.rttMs)} ms` : '-- ms';
      this.els.dbgMode.textContent = this.trackingMode;
      this.els.dbgMarkers.textContent = `${this.markerCount} / 4`;
      this.els.dbgX.textContent = `${this.lastPoseMm.x.toFixed(1)} mm`;
      this.els.dbgY.textContent = `${this.lastPoseMm.y.toFixed(1)} mm`;
      this.els.dbgZ.textContent = `${this.lastPoseMm.z.toFixed(1)} mm`;
    }, 100);
  }

  destroy() {
    clearInterval(this._debugTimer);
    this.host?.destroy();
    this.scene3d?.destroy();
    this.wakeLock?.disable();
  }
}
