/**
 * Hybrid Tracking Orchestrator:
 *   - QR Code scanning (jsQR) + 4-corner perspective initial 3D calibration
 *   - Layer A: Session-isolated 4-corner ArUco detection (ARUCO_MIP_16h3) + Planar PnP/POSIT (1..4 markers)
 *   - Layer B: Automatic fallback to WebXR SLAM (when enabled) or IMU + Sparse Optical Flow
 *   - 1€ Filter smoothing + anti-warp smooth re-acquisition blending
 */

import jsQR from 'jsqr';
import {
  createArucoDetector,
  getSessionMarkerWorldLayout,
  restrictDetectorToMarkerSet,
} from '../shared/aruco.js';
import { DEFAULT_CAMERA_POSE, DEFAULT_DISPLAY_SETTINGS } from '../shared/config.js';
import { PoseSmoother } from '../shared/filters.js';
import { estimateIntrinsics, estimatePoseFromQR, solvePlanarPnP } from './pnpSolver.js';
import { OpticalFlowImuTracker } from './opticalFlowImu.js';
import { WebXRAnchorTracker } from './webxrTracker.js';

export class HybridTracker {
  constructor(options = {}) {
    this.detector = createArucoDetector(1);
    this.smoother = new PoseSmoother({ minCutoff: 1.5, beta: 0.0045, dCutoff: 1.0 });
    this.flowImu = new OpticalFlowImuTracker();
    this.webxr = new WebXRAnchorTracker(options.onWebXRChange);

    this.focalScale = options.focalScale || 0.85;
    this.zoom = 1.0;

    // Paired display geometry (updated from URL params, QR payload, or WebRTC 'cfg' messages)
    this.displayConfig = {
      widthMm: 64.5,
      heightMm: 139.5,
      markerSizeMm: DEFAULT_DISPLAY_SETTINGS.markerSizeMm,
      markerMarginMm: DEFAULT_DISPLAY_SETTINGS.markerMarginMm,
      mset: 0,
      qrSizeMm: 46,
    };
    this.markerLayout = getSessionMarkerWorldLayout(this.displayConfig);
    restrictDetectorToMarkerSet(this.detector, this.displayConfig.mset);

    // Tracking state
    this.mode = 'lost'; // 'marker' | 'webxr' | 'flow_imu' | 'lost'
    this.wasFallback = false;
    this.hasEverLocked = false;
    this.lastValidPose = { pos: { ...DEFAULT_CAMERA_POSE }, R: null, rmsePx: 0 };
    this.lastOutputPos = { ...DEFAULT_CAMERA_POSE };
    this.lastDetectedMarkers = [];
    this.lastQrScanMs = 0;
  }

  updateDisplayConfig(partial) {
    this.displayConfig = {
      ...this.displayConfig,
      ...Object.fromEntries(
        Object.entries(partial).filter(([, v]) => v !== undefined && v !== null && !Number.isNaN(v))
      ),
    };
    this.markerLayout = getSessionMarkerWorldLayout(this.displayConfig);
    restrictDetectorToMarkerSet(this.detector, this.displayConfig.mset);
  }

  setFocalScale(focalScale) {
    this.focalScale = Math.max(0.5, Math.min(1.8, Number(focalScale) || 0.85));
  }

  setZoom(zoom) {
    this.zoom = Math.max(1.0, Math.min(4.0, Number(zoom) || 1.0));
  }

  async requestSensorPermissions() {
    return this.flowImu.requestPermissions();
  }

  /**
   * Scan current ImageData for a Display pairing QR code.
   * When found, parses pairing params AND computes initial 3D camera pose from the QR's 4 corners.
   */
  scanPairingQR(imageData, nowMs = performance.now()) {
    // Throttle jsQR slightly (~12 Hz) when actively hunting for a QR code
    if (nowMs - this.lastQrScanMs < 80) return null;
    this.lastQrScanMs = nowMs;

    const code = jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: 'dontInvert',
    });
    if (!code || !code.data) return null;

    const parsed = parsePairingUrl(code.data);
    if (!parsed) return null;

    // Update display geometry immediately from QR parameters
    this.updateDisplayConfig({
      widthMm: parsed.widthMm,
      heightMm: parsed.heightMm,
      mset: parsed.mset,
      markerSizeMm: parsed.markerSizeMm,
      markerMarginMm: parsed.markerMarginMm,
      qrSizeMm: parsed.qrSizeMm,
    });

    // Compute initial 3D camera position & orientation from QR code perspective homography
    const intrinsics = estimateIntrinsics(imageData.width, imageData.height, {
      focalScale: this.focalScale,
      zoom: this.zoom,
    });
    const qrSizeMm = parsed.qrSizeMm || Math.min(parsed.widthMm, parsed.heightMm) * 0.65;
    const calibPose = estimatePoseFromQR(code.location, qrSizeMm, intrinsics);

    if (calibPose) {
      this.hasEverLocked = true;
      this.lastValidPose = calibPose;
      this.lastOutputPos = this.smoother.reset(calibPose.pos, nowMs);
      this.flowImu.syncAnchor(calibPose.pos, calibPose.R, nowMs);
      this.webxr.syncAnchor(calibPose.pos, calibPose.R);
      this.mode = 'marker';
    }

    return {
      ...parsed,
      location: code.location,
      calibPose,
    };
  }

  /**
   * Process one camera video frame (RGBA ImageData) through Layer A -> Layer B hybrid pipeline.
   */
  processFrame(imageData, nowMs = performance.now()) {
    const intrinsics = estimateIntrinsics(imageData.width, imageData.height, {
      focalScale: this.focalScale,
      zoom: this.zoom,
    });

    // Always feed grayscale frame into Optical Flow so fallback has a fresh previous frame
    this.flowImu.pushFrame(imageData.data, imageData.width, imageData.height);

    // --- Layer A: Session-Isolated ArUco Marker Detection ---
    const rawMarkers = this.detector.detect(imageData);
    const validMarkers = [];
    const seenIds = new Set();

    for (let i = 0; i < rawMarkers.length; i++) {
      const m = rawMarkers[i];
      // STRICT anti-crosstalk filter: ignore every marker ID not in our paired session's 4-marker set
      if (!this.markerLayout.byId.has(m.id)) continue;
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      validMarkers.push(m);
    }

    this.lastDetectedMarkers = validMarkers;

    if (validMarkers.length >= 1) {
      const worldPts = [];
      const imagePts = [];
      for (const m of validMarkers) {
        const meta = this.markerLayout.byId.get(m.id);
        for (let k = 0; k < 4; k++) {
          worldPts.push(meta.corners[k]);
          imagePts.push(m.corners[k]);
        }
      }

      const singleMeta =
        validMarkers.length === 1 ? this.markerLayout.byId.get(validMarkers[0].id) : null;

      const solved = solvePlanarPnP(
        worldPts,
        imagePts,
        intrinsics,
        this.hasEverLocked ? this.lastValidPose : null,
        singleMeta
      );

      if (solved) {
        // Trigger smooth re-acquisition blend if returning from Layer B fallback
        if (this.wasFallback && this.lastOutputPos) {
          this.smoother.beginReacquireBlend(this.lastOutputPos, nowMs, 260);
        }

        const smoothed = this.hasEverLocked
          ? this.smoother.update(solved.pos, nowMs)
          : this.smoother.reset(solved.pos, nowMs);

        this.hasEverLocked = true;
        this.wasFallback = false;
        this.mode = 'marker';
        this.lastValidPose = solved;
        this.lastOutputPos = smoothed;

        // Keep Layer B anchors synced to absolute truth
        this.flowImu.syncAnchor(smoothed, solved.R, nowMs);
        this.webxr.syncAnchor(smoothed, solved.R);

        return {
          pos: smoothed,
          rawPos: solved.pos,
          mode: 'marker',
          markerCount: validMarkers.length,
          markers: validMarkers,
          rmsePx: solved.rmsePx,
          confidence: Math.min(1, 0.55 + validMarkers.length * 0.12),
        };
      }
    }

    // --- Layer B: Marker-Lost Fallback ---
    if (!this.hasEverLocked) {
      this.mode = 'lost';
      return {
        pos: this.lastOutputPos,
        rawPos: null,
        mode: 'lost',
        markerCount: 0,
        markers: [],
        rmsePx: null,
        confidence: 0,
      };
    }

    this.wasFallback = true;

    // Layer B.1: WebXR AR/SLAM (if active & anchored)
    const xrFallback = this.webxr.getFallbackPose();
    if (xrFallback) {
      const smoothed = this.smoother.update(xrFallback.pos, nowMs);
      this.mode = 'webxr';
      this.lastOutputPos = smoothed;
      return {
        pos: smoothed,
        rawPos: xrFallback.pos,
        mode: 'webxr',
        markerCount: 0,
        markers: [],
        rmsePx: null,
        confidence: xrFallback.confidence,
      };
    }

    // Layer B.2: IMU + Sparse Optical Flow with anti-drift damping (works on iOS Safari + Android)
    const flowFallback = this.flowImu.stepFallback(intrinsics, nowMs);
    const smoothed = this.smoother.update(flowFallback.pos, nowMs);
    this.lastOutputPos = smoothed;
    this.mode = flowFallback.isStale ? 'lost' : 'flow_imu';

    return {
      pos: smoothed,
      rawPos: flowFallback.pos,
      mode: this.mode,
      markerCount: 0,
      markers: [],
      rmsePx: null,
      confidence: flowFallback.confidence,
    };
  }

  destroy() {
    this.flowImu.stopImu();
    this.webxr.stop();
  }
}

/**
 * Parse pairing URL embedded in Display QR code:
 *   ?mode=camera&room=<roomId>&mset=<markerSetId>&w=<widthMm>&h=<heightMm>[&ms=...&mg=...&qr=...]
 */
export function parsePairingUrl(raw) {
  try {
    const url = new URL(raw, window.location.href);
    const p = url.searchParams;
    const room = p.get('room');
    if (!room) return null;
    return {
      room: room.trim().toLowerCase(),
      mset: Number(p.get('mset') ?? 0),
      widthMm: Number(p.get('w') ?? 64.5),
      heightMm: Number(p.get('h') ?? 139.5),
      markerSizeMm: p.has('ms') ? Number(p.get('ms')) : undefined,
      markerMarginMm: p.has('mg') ? Number(p.get('mg')) : undefined,
      qrSizeMm: p.has('qr') ? Number(p.get('qr')) : undefined,
    };
  } catch {
    return null;
  }
}
