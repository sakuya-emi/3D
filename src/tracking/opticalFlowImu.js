/**
 * Layer B Fallback Tracker: IMU (Gyroscope + Linear Acceleration) + Sparse Optical Flow.
 * Runs cleanly on ALL devices including iOS Safari (no WebXR required).
 *
 * Key ideas:
 * 1. Maintains a downsampled 160x90 grayscale buffer and computes fast block-matching
 *    optical flow across a 6x4 grid of textured patches with median outlier rejection.
 * 2. Uses Gyroscope rotationRate to subtract pure camera-rotation pixel flow so only
 *    true translational parallax remains, and integrates camera orientation R.
 * 3. Estimates depth change (dZ) from radial expansion/contraction of tracked patches.
 * 4. Applies exponential damping when markers stay absent to prevent unbounded drift.
 */

import { clamp } from '../shared/config.js';
import { mat3Mul, rodrigues } from './pnpSolver.js';

const FLOW_W = 160;
const FLOW_H = 90;
const PATCH_RADIUS = 3; // 7x7 patch
const SEARCH_RADIUS = 7; // ±7 px search window on 160x90 (~±4.5% of frame per frame)

export class OpticalFlowImuTracker {
  constructor() {
    this.imuActive = false;
    this.imuPermissionState = 'unknown';

    // Downsampled grayscale ping-pong buffers
    this.prevGray = null;
    this.currGray = new Uint8Array(FLOW_W * FLOW_H);

    // Sensor state (rad/s and m/s^2 in camera-aligned frame)
    this.gyroRadPerSec = { x: 0, y: 0, z: 0 };
    this.linearAccel = { x: 0, y: 0, z: 0 };
    this.lastMotionMs = 0;

    // Estimated world pose & velocity (mm, mm/s)
    this.pos = { x: 0, y: 0, z: 420 };
    this.vel = { x: 0, y: 0, z: 0 };
    this.R = [
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, -1],
    ];
    this.lastAnchorTimeMs = 0;
    this.lastStepMs = 0;

    this._onDeviceMotion = this._onDeviceMotion.bind(this);
  }

  /**
   * Must be called inside a user gesture (click/tap) handler on iOS Safari!
   */
  async requestPermissions() {
    let granted = true;
    try {
      if (
        typeof DeviceMotionEvent !== 'undefined' &&
        typeof DeviceMotionEvent.requestPermission === 'function'
      ) {
        const res = await DeviceMotionEvent.requestPermission();
        if (res !== 'granted') granted = false;
      }
      if (
        typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function'
      ) {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') granted = false;
      }
    } catch {
      granted = false;
    }

    this.imuPermissionState = granted ? 'granted' : 'denied';
    if (granted) {
      this.startImu();
    }
    return granted;
  }

  startImu() {
    if (this.imuActive) return;
    if (typeof window !== 'undefined' && 'DeviceMotionEvent' in window) {
      window.addEventListener('devicemotion', this._onDeviceMotion, { passive: true });
      this.imuActive = true;
    }
  }

  stopImu() {
    if (!this.imuActive) return;
    window.removeEventListener('devicemotion', this._onDeviceMotion);
    this.imuActive = false;
  }

  _onDeviceMotion(ev) {
    const now = performance.now();
    this.lastMotionMs = now;

    // Device rotationRate is in deg/s on most browsers (iOS Safari & Android Chrome)
    const rr = ev.rotationRate;
    if (rr && (rr.alpha !== null || rr.beta !== null || rr.gamma !== null)) {
      const degToRad = Math.PI / 180;
      const angle = this._getScreenAngle();
      // Raw device axes: beta = pitch (X), gamma = roll/yaw (Y), alpha = Z
      const bx = (rr.beta || 0) * degToRad;
      const gy = (rr.gamma || 0) * degToRad;
      const az = (rr.alpha || 0) * degToRad;

      // Map device axes to camera image axes (+X right, +Y down, +Z forward)
      if (angle === 90) {
        this.gyroRadPerSec.x = -gy;
        this.gyroRadPerSec.y = bx;
        this.gyroRadPerSec.z = az;
      } else if (angle === 270 || angle === -90) {
        this.gyroRadPerSec.x = gy;
        this.gyroRadPerSec.y = -bx;
        this.gyroRadPerSec.z = az;
      } else {
        this.gyroRadPerSec.x = bx;
        this.gyroRadPerSec.y = gy;
        this.gyroRadPerSec.z = az;
      }
    }

    const acc = ev.acceleration;
    if (acc && (acc.x !== null || acc.y !== null || acc.z !== null)) {
      // Gentle low-pass to reject high-frequency hand tremor
      const alpha = 0.25;
      this.linearAccel.x = this.linearAccel.x * (1 - alpha) + (acc.x || 0) * alpha;
      this.linearAccel.y = this.linearAccel.y * (1 - alpha) + (acc.y || 0) * alpha;
      this.linearAccel.z = this.linearAccel.z * (1 - alpha) + (acc.z || 0) * alpha;
    }
  }

  _getScreenAngle() {
    if (typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.angle === 'number') {
      return screen.orientation.angle;
    }
    if (typeof window !== 'undefined' && typeof window.orientation === 'number') {
      return window.orientation;
    }
    return 0;
  }

  /**
   * Downsample RGBA ImageData into our 160x90 grayscale buffer every frame
   * (even while Layer A is locked, so fallback has an immediate previous frame ready!).
   */
  pushFrame(rgbaData, width, height) {
    if (!this.prevGray) {
      this.prevGray = new Uint8Array(FLOW_W * FLOW_H);
      this._downsampleGray(rgbaData, width, height, this.prevGray);
      this.currGray.set(this.prevGray);
      return;
    }
    // Swap previous and current
    const tmp = this.prevGray;
    this.prevGray = this.currGray;
    this.currGray = tmp;
    this._downsampleGray(rgbaData, width, height, this.currGray);
  }

  /**
   * Synchronize anchor pose from Layer A (ArUco PnP) or QR calibration.
   */
  syncAnchor(pos, R, timestampMs = performance.now()) {
    if (this.lastAnchorTimeMs > 0) {
      const dt = Math.max(0.01, Math.min(0.2, (timestampMs - this.lastAnchorTimeMs) / 1000));
      const vx = (pos.x - this.pos.x) / dt;
      const vy = (pos.y - this.pos.y) / dt;
      const vz = (pos.z - this.pos.z) / dt;
      // Exponentially smooth velocity estimate for smooth hand-off
      this.vel.x = this.vel.x * 0.65 + clamp(vx, -1200, 1200) * 0.35;
      this.vel.y = this.vel.y * 0.65 + clamp(vy, -1200, 1200) * 0.35;
      this.vel.z = this.vel.z * 0.65 + clamp(vz, -1200, 1200) * 0.35;
    } else {
      this.vel.x = 0;
      this.vel.y = 0;
      this.vel.z = 0;
    }

    this.pos = { x: pos.x, y: pos.y, z: pos.z };
    if (R) {
      this.R = [
        [...R[0]],
        [...R[1]],
        [...R[2]],
      ];
    }
    this.lastAnchorTimeMs = timestampMs;
    this.lastStepMs = timestampMs;
  }

  /**
   * Advance fallback pose by one frame using Optical Flow + IMU with drift damping.
   */
  stepFallback(intrinsics, timestampMs = performance.now()) {
    const dt = this.lastStepMs > 0
      ? Math.max(0.005, Math.min(0.1, (timestampMs - this.lastStepMs) / 1000))
      : 0.033;
    this.lastStepMs = timestampMs;

    const lostSec = this.lastAnchorTimeMs > 0
      ? Math.max(0, (timestampMs - this.lastAnchorTimeMs) / 1000)
      : 0;

    // Exponential anti-drift damping: active for ~2.5s then smoothly coasts to rest
    const damping = Math.exp(-lostSec * 1.35);

    const hasFreshImu = this.imuActive && (timestampMs - this.lastMotionMs) < 300;

    // 1. Update camera orientation from Gyroscope
    if (hasFreshImu) {
      const dR = rodrigues(
        -this.gyroRadPerSec.x * dt,
        -this.gyroRadPerSec.y * dt,
        -this.gyroRadPerSec.z * dt
      );
      this.R = mat3Mul(dR, this.R);
    }

    // 2. Compute sparse optical flow on 160x90 frame
    const flow = this._computeSparseFlow();
    const scaleX = FLOW_W / Math.max(1, intrinsics.width);
    const scaleY = FLOW_H / Math.max(1, intrinsics.height);
    const fFlow = intrinsics.fx * ((scaleX + scaleY) * 0.5);

    let dCamX = 0;
    let dCamY = 0;
    let dCamZ = 0;
    let confidence = 0.25 * damping;

    if (flow.inliers >= 4) {
      let du = flow.medianDu;
      let dv = flow.medianDv;

      // Subtract rotational optical flow when IMU gyroscope is active
      if (hasFreshImu) {
        const rotDu = -fFlow * this.gyroRadPerSec.y * dt;
        const rotDv = fFlow * this.gyroRadPerSec.x * dt;
        du -= clamp(rotDu, -6, 6);
        dv -= clamp(rotDv, -6, 6);
      }

      // Convert pixel translation -> camera-frame displacement (mm) using current depth Z
      const depthMm = clamp(this.pos.z, 120, 1500);
      dCamX = -(du / fFlow) * depthMm;
      dCamY = -(dv / fFlow) * depthMm;
      dCamZ = -clamp(flow.divergence, -0.06, 0.06) * depthMm * 0.7;

      confidence = clamp((flow.inliers / 16) * damping, 0.1, 0.85);
    }

    // Blend tiny damped linear acceleration cue if available
    if (hasFreshImu) {
      const accelGain = 0.15 * damping;
      // m/s^2 -> mm/s^2 (*1000), small integration contribution
      dCamX += clamp(this.linearAccel.x, -4, 4) * 1000 * dt * dt * accelGain;
      dCamY += clamp(-this.linearAccel.y, -4, 4) * 1000 * dt * dt * accelGain;
    }

    // Transform camera-frame displacement into Display World Frame: dWorld = R^T * dCam
    const dWx = (this.R[0][0] * dCamX + this.R[1][0] * dCamY + this.R[2][0] * dCamZ) * damping;
    const dWy = (this.R[0][1] * dCamX + this.R[1][1] * dCamY + this.R[2][1] * dCamZ) * damping;
    const dWz = (this.R[0][2] * dCamX + this.R[1][2] * dCamY + this.R[2][2] * dCamZ) * damping;

    // Coast residual velocity smoothly with damping
    const velDecay = Math.exp(-dt * 4.5);
    this.vel.x = this.vel.x * velDecay + (dWx / dt) * (1 - velDecay);
    this.vel.y = this.vel.y * velDecay + (dWy / dt) * (1 - velDecay);
    this.vel.z = this.vel.z * velDecay + (dWz / dt) * (1 - velDecay);

    this.pos = {
      x: clamp(this.pos.x + dWx + this.vel.x * dt * 0.25 * damping, -1200, 1200),
      y: clamp(this.pos.y + dWy + this.vel.y * dt * 0.25 * damping, -1000, 1000),
      z: clamp(this.pos.z + dWz + this.vel.z * dt * 0.25 * damping, 80, 2200),
    };

    const isStale = lostSec > 3.2 || confidence < 0.08;
    return {
      pos: { ...this.pos },
      R: this.R,
      confidence,
      lostSec,
      isStale,
    };
  }

  _downsampleGray(rgba, srcW, srcH, dst) {
    const xStep = srcW / FLOW_W;
    const yStep = srcH / FLOW_H;
    for (let y = 0; y < FLOW_H; y++) {
      const sy = Math.min(srcH - 1, (y * yStep) | 0);
      const rowOffset = sy * srcW;
      const dstRow = y * FLOW_W;
      for (let x = 0; x < FLOW_W; x++) {
        const sx = Math.min(srcW - 1, (x * xStep) | 0);
        const idx = (rowOffset + sx) << 2;
        // Fast luma approximation
        dst[dstRow + x] = (rgba[idx] * 77 + rgba[idx + 1] * 150 + rgba[idx + 2] * 29) >> 8;
      }
    }
  }

  /**
   * Sparse 6x4 block-matching optical flow with gradient pre-filter and median consensus.
   */
  _computeSparseFlow() {
    if (!this.prevGray) {
      return { medianDu: 0, medianDv: 0, divergence: 0, inliers: 0 };
    }
    const prev = this.prevGray;
    const curr = this.currGray;

    const cols = 6;
    const rows = 4;
    const marginX = SEARCH_RADIUS + PATCH_RADIUS + 4;
    const marginY = SEARCH_RADIUS + PATCH_RADIUS + 4;
    const stepX = (FLOW_W - marginX * 2) / (cols - 1);
    const stepY = (FLOW_H - marginY * 2) / (rows - 1);

    const dus = [];
    const dvs = [];
    const pts = [];

    for (let gy = 0; gy < rows; gy++) {
      const cy = Math.round(marginY + gy * stepY);
      for (let gx = 0; gx < cols; gx++) {
        const cx = Math.round(marginX + gx * stepX);

        // Reject flat/textureless patches
        const grad =
          Math.abs(prev[cy * FLOW_W + cx + 2] - prev[cy * FLOW_W + cx - 2]) +
          Math.abs(prev[(cy + 2) * FLOW_W + cx] - prev[(cy - 2) * FLOW_W + cx]);
        if (grad < 12) continue;

        let bestSad = Infinity;
        let bestDx = 0;
        let bestDy = 0;

        // Coarse-to-fine 2-step search (step 2, then ±1 refinement)
        for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy += 2) {
          for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx += 2) {
            const sad = this._patchSad(prev, curr, cx, cy, cx + dx, cy + dy);
            if (sad < bestSad) {
              bestSad = sad;
              bestDx = dx;
              bestDy = dy;
            }
          }
        }

        // Fine ±1 refinement around coarse best
        let fineBestSad = bestSad;
        let fineDx = bestDx;
        let fineDy = bestDy;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = bestDx + dx;
            const ny = bestDy + dy;
            if (Math.abs(nx) > SEARCH_RADIUS || Math.abs(ny) > SEARCH_RADIUS) continue;
            const sad = this._patchSad(prev, curr, cx, cy, cx + nx, cy + ny);
            if (sad < fineBestSad) {
              fineBestSad = sad;
              fineDx = nx;
              fineDy = ny;
            }
          }
        }

        // Reject poor matches (avg intensity diff > 24 per pixel on 49 pixels)
        if (fineBestSad < 49 * 24) {
          dus.push(fineDx);
          dvs.push(fineDy);
          pts.push({ x: cx - FLOW_W * 0.5, y: cy - FLOW_H * 0.5, du: fineDx, dv: fineDy });
        }
      }
    }

    if (dus.length < 4) {
      return { medianDu: 0, medianDv: 0, divergence: 0, inliers: dus.length };
    }

    const medianDu = median(dus);
    const medianDv = median(dvs);

    // Estimate radial divergence around image center for Z-axis zoom/approach cue
    const divs = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const r2 = p.x * p.x + p.y * p.y;
      if (r2 < 140) continue;
      const rdu = p.du - medianDu;
      const rdv = p.dv - medianDv;
      if (Math.hypot(rdu, rdv) > 4) continue;
      divs.push((p.x * rdu + p.y * rdv) / r2);
    }

    return {
      medianDu,
      medianDv,
      divergence: divs.length >= 3 ? median(divs) : 0,
      inliers: dus.length,
    };
  }

  _patchSad(prev, curr, x0, y0, x1, y1) {
    let sad = 0;
    for (let py = -PATCH_RADIUS; py <= PATCH_RADIUS; py++) {
      const r0 = (y0 + py) * FLOW_W + x0;
      const r1 = (y1 + py) * FLOW_W + x1;
      for (let px = -PATCH_RADIUS; px <= PATCH_RADIUS; px++) {
        sad += Math.abs(prev[r0 + px] - curr[r1 + px]);
      }
    }
    return sad;
  }
}

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) * 0.5 : sorted[mid];
}
