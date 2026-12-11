/**
 * Layer B Optional WebXR AR/SLAM Tracker (Android Chrome / WebXR-capable browsers).
 * Continuously aligns the WebXR local reference space to the Display World Frame
 * whenever ArUco markers are locked, and provides SLAM-anchored 6-DOF fallback
 * when all markers leave the camera frame.
 */

export class WebXRAnchorTracker {
  constructor(onStateChange = () => {}) {
    this.onStateChange = onStateChange;
    this.supported = false;
    this.active = false;
    this.session = null;
    this.refSpace = null;
    this.gl = null;
    this.canvas = null;

    // Latest raw XR viewer pose (meters, quaternion [x, y, z, w])
    this.latestXrPos = null;
    this.latestXrQuat = null;
    this.latestXrTimeMs = 0;

    // Rigid anchor mapping: Display World (mm) from XR World (m -> mm)
    this.anchorValid = false;
    this.anchorXrPosMm = null;
    this.anchorXrRot = null;
    this.anchorDisplayPosMm = null;
    this.anchorDisplayRot = null;
  }

  async checkSupport() {
    if (typeof navigator === 'undefined' || !navigator.xr) {
      this.supported = false;
      return false;
    }
    try {
      this.supported = await navigator.xr.isSessionSupported('immersive-ar');
    } catch {
      this.supported = false;
    }
    return this.supported;
  }

  /**
   * Opt-in start (must be triggered by user interaction on supported browsers).
   */
  async start(domOverlayRoot = document.body) {
    if (this.active) return true;
    const ok = await this.checkSupport();
    if (!ok) return false;

    try {
      const sessionInit = {
        optionalFeatures: ['dom-overlay', 'local'],
        domOverlay: { root: domOverlayRoot },
      };
      this.session = await navigator.xr.requestSession('immersive-ar', sessionInit);

      this.canvas = document.createElement('canvas');
      this.gl = this.canvas.getContext('webgl', { xrCompatible: true });
      if (!this.gl) throw new Error('WebGL XR context unavailable');

      await this.gl.makeXRCompatible();
      this.session.updateRenderState({
        baseLayer: new XRWebGLLayer(this.session, this.gl),
      });

      this.refSpace = await this.session.requestReferenceSpace('local');
      this.active = true;
      this.onStateChange(true);

      this.session.addEventListener('end', () => {
        this.active = false;
        this.session = null;
        this.refSpace = null;
        this.anchorValid = false;
        this.onStateChange(false);
      });

      const onFrame = (time, frame) => {
        if (!this.active || !this.session) return;
        const pose = frame.getViewerPose(this.refSpace);
        if (pose) {
          const { position, orientation } = pose.transform;
          this.latestXrPos = { x: position.x, y: position.y, z: position.z };
          this.latestXrQuat = {
            x: orientation.x,
            y: orientation.y,
            z: orientation.z,
            w: orientation.w,
          };
          this.latestXrTimeMs = performance.now();
        }
        this.session.requestAnimationFrame(onFrame);
      };
      this.session.requestAnimationFrame(onFrame);
      return true;
    } catch {
      await this.stop();
      return false;
    }
  }

  async stop() {
    if (this.session) {
      try {
        await this.session.end();
      } catch {
        // ignore
      }
    }
    this.active = false;
    this.session = null;
    this.refSpace = null;
    this.anchorValid = false;
    this.onStateChange(false);
  }

  /**
   * Anchor WebXR relative displacement to the latest absolute ArUco pose.
   */
  syncAnchor(displayPosMm, displayCamRot) {
    if (!this.active || !this.latestXrPos || !this.latestXrQuat) return;
    if (performance.now() - this.latestXrTimeMs > 250) return;

    this.anchorXrPosMm = {
      x: this.latestXrPos.x * 1000,
      y: this.latestXrPos.y * 1000,
      z: this.latestXrPos.z * 1000,
    };
    this.anchorXrRot = quatToMat3(this.latestXrQuat);
    this.anchorDisplayPosMm = { ...displayPosMm };
    // Camera-to-Display rotation = R^T (where R maps Display -> Camera)
    this.anchorDisplayRot = displayCamRot
      ? [
          [displayCamRot[0][0], displayCamRot[1][0], displayCamRot[2][0]],
          [displayCamRot[0][1], displayCamRot[1][1], displayCamRot[2][1]],
          [displayCamRot[0][2], displayCamRot[1][2], displayCamRot[2][2]],
        ]
      : [
          [1, 0, 0],
          [0, -1, 0],
          [0, 0, -1],
        ];
    this.anchorValid = true;
  }

  /**
   * Compute Display-space camera position (mm) from WebXR SLAM displacement relative to anchor.
   */
  getFallbackPose() {
    if (!this.active || !this.anchorValid || !this.latestXrPos) return null;
    if (performance.now() - this.latestXrTimeMs > 250) return null;

    // Delta in XR world coordinates (mm)
    const dx = this.latestXrPos.x * 1000 - this.anchorXrPosMm.x;
    const dy = this.latestXrPos.y * 1000 - this.anchorXrPosMm.y;
    const dz = this.latestXrPos.z * 1000 - this.anchorXrPosMm.z;

    // Express delta in camera frame at anchor instant: dCamXr = R_xr^T * dXr
    // Note: WebXR camera has +Y up, -Z forward; our camera frame has +Y down, +Z forward
    const Rx = this.anchorXrRot;
    const cx = Rx[0][0] * dx + Rx[1][0] * dy + Rx[2][0] * dz;
    const cy = -(Rx[0][1] * dx + Rx[1][1] * dy + Rx[2][1] * dz);
    const cz = -(Rx[0][2] * dx + Rx[1][2] * dy + Rx[2][2] * dz);

    // Map camera-frame delta into Display World Frame using anchorDisplayRot (R_display_from_cam)
    const Rd = this.anchorDisplayRot;
    const wx = Rd[0][0] * cx + Rd[0][1] * cy + Rd[0][2] * cz;
    const wy = Rd[1][0] * cx + Rd[1][1] * cy + Rd[1][2] * cz;
    const wz = Rd[2][0] * cx + Rd[2][1] * cy + Rd[2][2] * cz;

    return {
      pos: {
        x: this.anchorDisplayPosMm.x + wx,
        y: this.anchorDisplayPosMm.y + wy,
        z: Math.max(80, this.anchorDisplayPosMm.z + wz),
      },
      confidence: 0.9,
    };
  }
}

function quatToMat3({ x, y, z, w }) {
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  return [
    [1 - (yy + zz), xy - wz, xz + wy],
    [xy + wz, 1 - (xx + zz), yz - wx],
    [xz - wy, yz + wx, 1 - (xx + yy)],
  ];
}
