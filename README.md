# Spatial Window 3D

スマホ2台を連携させ、撮影カメラの3D相対位置に連動する **非対称投影（Off-Axis Projection）** 裸眼立体風ディスプレイを撮影・録画できる静的 Web アプリケーションです。

- **ライブ公開URL（GitHub Pages）**:
  - トップ（モード選択）: https://sakuya-emi.github.io/3D/
  - Display 側（表示端末）: https://sakuya-emi.github.io/3D/?mode=display
  - Camera 側（撮影端末）: https://sakuya-emi.github.io/3D/?mode=camera

## 主な特徴

- **サーバーレス WebRTC DataChannel**: PeerJS パブリックシグナリング後に P2P 接続（`reliable: false` の低遅延パケット送信）。
- **混線防止（マルチペア対応）**: Display 起動ごとに固有 `roomId` と 60 種の独立 ArUco マーカーセット（`ARUCO_MIP_16h3` × 4 隅）を生成。Camera 側はペアリングした 4 ID のみを追跡対象とします。
- **QR 4隅初期キャリブレーション**: QR コード読み取り時に 4 隅の透視変換から初期 3D カメラ位置を自動算出。
- **ハイブリッド位置トラッキング（iOS / Android 両対応）**:
  - **Layer A**: 四隅の極小 ArUco マーカーから Planar Homography + Levenberg-Marquardt PnP + POSIT で 3D 位置 `(x, y, z)` を推定（1〜4 個の可視マーカーに対応）。
  - **Layer B**: マーカー全消失時は WebXR AR/SLAM（対応 Android 端末・任意有効化）または IMU（ジャイロ/加速度）＋スパースオプティカルフロー（iOS Safari 含む全端末）で自動補完し、減衰ダンピングでドリフトを抑制。再検出時は 1€ Filter＋スムーズ補間でワープを防止。
- **Kooima 非対称投影（Three.js）**: 物理 mm サイズ準拠の仮想ウィンドウ（`z = 0`）を基準にフラスタムを毎フレーム更新。奥行きグリッドルーム＋飛び出しオーブ付き 3D シーンに加え、自作 `.glb / .gltf` の読み込みにも対応。
- **クリーン録画・保存**: MediaRecorder API（iOS MP4 / Android WebM 自動判別）＋クロップ倍率オプション。トラッキング状態 HUD はプレビューのみ表示し録画映像には焼き込みません。

## ローカル開発・スマホ実機テスト（HTTPS 必須）

スマートフォンの `getUserMedia`（カメラ）や `DeviceMotionEvent`（ジャイロ）は **HTTPS** 環境でのみ動作します。

```bash
npm install
npm run dev
```

実機スマホでローカルテストする場合は、以下のいずれかで HTTPS 化してください。

1. **Cloudflare Tunnel（最短・証明書不要）**:
   ```bash
   npx cloudflared tunnel --url http://localhost:5173
   ```
   発行された `https://*.trycloudflare.com` を2台のスマホで開きます。
2. **mkcert（同一 Wi-Fi LAN 内で低遅延テスト）**:
   ```bash
   mkcert -install
   mkcert localhost 192.168.x.x
   ```
   生成した証明書を Vite の `server.https` に指定して起動します。

## ビルド

```bash
npm run build
```

`main` ブランチへ push すると GitHub Actions（`.github/workflows/deploy-pages.yml`）が自動でビルド・GitHub Pages へデプロイします。