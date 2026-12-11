/**
 * Application entry point and mode router.
 *   - ?mode=display -> DisplayApp (Off-Axis 3D Spatial Display + QR Host)
 *   - ?mode=camera  -> CameraApp  (ArUco + Hybrid Tracking + Clean Recorder)
 *   - default       -> Mode selection landing page
 */

import './styles/main.css';

const root = document.getElementById('app');
const params = new URLSearchParams(window.location.search);
const mode = (params.get('mode') || '').toLowerCase();

let activeApp = null;

async function bootstrap() {
  if (mode === 'display') {
    const { DisplayApp } = await import('./display/displayApp.js');
    activeApp = new DisplayApp(root);
  } else if (mode === 'camera') {
    const { CameraApp } = await import('./camera/cameraApp.js');
    activeApp = new CameraApp(root, {
      room: params.get('room') || undefined,
      mset: params.has('mset') ? Number(params.get('mset')) : undefined,
      widthMm: params.has('w') ? Number(params.get('w')) : undefined,
      heightMm: params.has('h') ? Number(params.get('h')) : undefined,
      markerSizeMm: params.has('ms') ? Number(params.get('ms')) : undefined,
      markerMarginMm: params.has('mg') ? Number(params.get('mg')) : undefined,
      qrSizeMm: params.has('qr') ? Number(params.get('qr')) : undefined,
    });
  } else {
    renderLanding(root);
  }
}

bootstrap();

window.addEventListener('beforeunload', () => {
  activeApp?.destroy?.();
});

function renderLanding(container) {
  const base = new URL(window.location.href);
  base.search = '';
  base.hash = '';
  const displayUrl = `${base.toString()}?mode=display`;
  const cameraUrl = `${base.toString()}?mode=camera`;

  container.innerHTML = `
    <div class="landing">
      <div class="landing-shell">
        <header class="landing-header">
          <div class="brand">
            <span class="brand-mark" aria-hidden="true"></span>
            <span class="brand-name">SPATIAL WINDOW 3D</span>
          </div>
          <span class="mono version-tag">P2P · OFF-AXIS · STATIC</span>
        </header>

        <section class="hero">
          <div class="eyebrow">DUAL-SMARTPHONE VIRTUAL PRODUCTION</div>
          <h1>カメラ視点に連動する<br />裸眼立体風ディスプレイ</h1>
          <p class="hero-lead">
            2台のスマートフォンをサーバーレス WebRTC で直結。撮影カメラの3D相対位置をリアルタイム推定し、表示側スマホに Kooima 非対称投影（Off-Axis Projection）で奥行きと飛び出しを描画・録画します。
          </p>

          <div class="mode-grid">
            <a class="mode-card mode-card-display" href="${displayUrl}" id="link-display-mode">
              <div class="mode-card-top">
                <span class="mode-index mono">01</span>
                <span class="mode-tag">机に置く端末</span>
              </div>
              <h2>Display モード</h2>
              <p>
                3D空間とセッション専用の四隅ArUcoマーカー・接続用QRコードを表示。自作 <code>.glb / .gltf</code> モデルの読み込みにも対応。
              </p>
              <div class="mode-cta">
                <span>Display 側を起動</span>
                <span aria-hidden="true">→</span>
              </div>
            </a>

            <a class="mode-card mode-card-camera" href="${cameraUrl}" id="link-camera-mode">
              <div class="mode-card-top">
                <span class="mode-index mono">02</span>
                <span class="mode-tag">撮影・録画する端末</span>
              </div>
              <h2>Camera モード</h2>
              <p>
                QRコード読取で自動ペアリング＆初期位置キャリブレーション。マーカー消失時も WebXR / IMU＋オプティカルフローで追従し、HUDなしのクリーン映像を録画保存。
              </p>
              <div class="mode-cta">
                <span>Camera 側を起動</span>
                <span aria-hidden="true">→</span>
              </div>
            </a>
          </div>
        </section>

        <section class="spec-strip" aria-label="技術仕様">
          <div class="spec-item">
            <div class="spec-k mono">PROJECTION</div>
            <div class="spec-v">Kooima 非対称フラスタム（物理 mm 準拠）</div>
          </div>
          <div class="spec-item">
            <div class="spec-k mono">TRACKING</div>
            <div class="spec-v">専用 ArUco PnP/POSIT + WebXR / IMU+Flow</div>
          </div>
          <div class="spec-item">
            <div class="spec-k mono">ANTI-CROSSTALK</div>
            <div class="spec-v">固有 Room ID + 60種の独立マーカーセット</div>
          </div>
          <div class="spec-item">
            <div class="spec-k mono">RECORDING</div>
            <div class="spec-v">iOS MP4 / Android WebM 自動判別・クロップ録画</div>
          </div>
        </section>

        <footer class="landing-footer">
          <p>
            使い方: 1台目で <strong>Display モード</strong> を開き、画面サイズプリセットを選択 → 2台目の標準カメラまたは <strong>Camera モード</strong> でQRを読み取るだけで接続されます。
          </p>
        </footer>
      </div>
    </div>
  `;
}
