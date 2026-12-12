/**
 * Dedicated Web Worker for Computer Vision:
 * - High-resolution QR scanning (`qr_scan` using jsQR with attemptBoth) + 4-corner 3D calibration
 * - External QR calibration (`qr_calibrate` when native BarcodeDetector finds corners on main thread)
 * - Fast session-isolated ArUco detection (4-ID pruned dictionary + sub-pixel corners)
 * - Planar PnP + radial fisheye undistortion (k1) + Layer B Optical Flow / IMU fallback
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

const detector = createArucoDetector(1);
const smoother = new PoseSmoother();
const flowImu = new OpticalFlowImuTracker();

let focalScale = 0.78;
let zoom = 1.0;
let undistortK1 = 0.06;
let displayConfig = {
  widthMm: 64.5,
  heightMm: 139.5,
  markerSizeMm: DEFAULT_DISPLAY_SETTINGS.markerSizeMm,
  markerMarginMm: DEFAULT_DISPLAY_SETTINGS.markerMarginMm,
  mset: 0,
  qrSizeMm: 42,
};
let markerLayout = getSessionMarkerWorldLayout(displayConfig);
restrictDetectorToMarkerSet(detector, displayConfig.mset);

let wasFallback = false;
let hasEverLocked = false;
let lastValidPose = { pos: { ...DEFAULT_CAMERA_POSE }, R: null, rmsePx: 0 };
let lastOutputPos = { ...DEFAULT_CAMERA_POSE };

function updateConfig(partial) {
  displayConfig = {
    ...displayConfig,
    ...Object.fromEntries(
      Object.entries(partial).filter(([, v]) => v !== undefined && v !== null && !Number.isNaN(v))
    ),
  };
  markerLayout = getSessionMarkerWorldLayout(displayConfig);
  restrictDetectorToMarkerSet(detector, displayConfig.mset);
}

function parsePairingUrl(raw, baseHref) {
  try {
    const trimmed = String(raw || '').trim();
    const url = new URL(trimmed, baseHref || 'https://localhost/');
    const p = url.searchParams;
    const room = p.get('room');
    if (!room) return null;
    const w = Number(p.get('w') ?? 64.5);
    const h = Number(p.get('h') ?? 139.5);
    const minSide = Math.min(w, h);
    const defaultQrMm = Math.min(Math.max(minSide * 0.58, 34), 92);
    return {
      room: room.trim().toLowerCase(),
      mset: Number(p.get('mset') ?? 0),
      widthMm: w,
      heightMm: h,
      markerSizeMm: p.has('ms') ? Number(p.get('ms')) : undefined,
      markerMarginMm: p.has('mg') ? Number(p.get('mg')) : undefined,
      qrSizeMm: p.has('qr') ? Number(p.get('qr')) : defaultQrMm,
    };
  } catch {
    return null;
  }
}

function applyQrCalibration(parsed, location, fullW, fullH, nowMs) {
  updateConfig({
    widthMm: parsed.widthMm,
    heightMm: parsed.heightMm,
    mset: parsed.mset,
    markerSizeMm: parsed.markerSizeMm,
    markerMarginMm: parsed.markerMarginMm,
    qrSizeMm: parsed.qrSizeMm,
  });

  let calibPose = null;
  if (location && fullW > 0 && fullH > 0) {
    const intrinsics = estimateIntrinsics(fullW, fullH, {
      focalScale,
      zoom,
      k1: undistortK1,
    });
    const qrSizeMm = parsed.qrSizeMm || Math.min(parsed.widthMm, parsed.heightMm) * 0.58;
    calibPose = estimatePoseFromQR(location, qrSizeMm, intrinsics);
    if (calibPose) {
      hasEverLocked = true;
      lastValidPose = calibPose;
      lastOutputPos = smoother.reset(calibPose.pos, nowMs);
      flowImu.syncAnchor(calibPose.pos, calibPose.R, nowMs);
    }
  }

  return {
    ...parsed,
    calibPos: calibPose?.pos || null,
    calibR: calibPose?.R || null,
  };
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  if (msg.type === 'config') {
    updateConfig(msg.config);
    return;
  }

  if (msg.type === 'params') {
    if (msg.focalScale != null) focalScale = Math.max(0.35, Math.min(2.2, Number(msg.focalScale) || 0.78));
    if (msg.zoom != null) zoom = Math.max(1.0, Math.min(5.0, Number(msg.zoom) || 1.0));
    if (msg.k1 != null) undistortK1 = Math.max(-0.35, Math.min(0.65, Number(msg.k1) || 0));
    return;
  }

  if (msg.type === 'imu') {
    flowImu.imuActive = true;
    flowImu.lastMotionMs = msg.nowMs || performance.now();
    if (msg.gyro) flowImu.gyroRadPerSec = msg.gyro;
    if (msg.accel) flowImu.linearAccel = msg.accel;
    return;
  }

  // External native BarcodeDetector hit -> run 4-corner 3D calibration inside worker
  if (msg.type === 'qr_calibrate') {
    const parsed = parsePairingUrl(msg.rawData, msg.baseHref);
    if (!parsed) {
      self.postMessage({ type: 'qr_result', qrHit: null });
      return;
    }
    const qrHit = applyQrCalibration(parsed, msg.location, msg.fullW, msg.fullH, msg.nowMs);
    self.postMessage({ type: 'qr_result', qrHit });
    return;
  }

  // Dedicated high-resolution QR scan pass (runs on crisp 560x560 center crop or full frame)
  if (msg.type === 'qr_scan') {
    const { buffer, width, height, crop, fullW, fullH, baseHref, nowMs } = msg;
    const data = new Uint8ClampedArray(buffer);
    const code = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });
    if (!code || !code.data) {
      self.postMessage({ type: 'qr_result', qrHit: null });
      return;
    }

    const parsed = parsePairingUrl(code.data, baseHref);
    if (!parsed) {
      self.postMessage({ type: 'qr_result', qrHit: null, rawNonPairing: code.data });
      return;
    }

    // Map crop-space corners back to full-video coordinates for accurate PnP calibration
    const mapPt = (pt) => {
      if (!crop) return pt;
      return {
        x: crop.sx + (pt.x / width) * crop.sw,
        y: crop.sy + (pt.y / height) * crop.sh,
      };
    };
    const mappedLocation = code.location
      ? {
          topLeftCorner: mapPt(code.location.topLeftCorner),
          topRightCorner: mapPt(code.location.topRightCorner),
          bottomRightCorner: mapPt(code.location.bottomRightCorner),
          bottomLeftCorner: mapPt(code.location.bottomLeftCorner),
        }
      : null;

    const qrHit = applyQrCalibration(
      parsed,
      mappedLocation,
      fullW || width,
      fullH || height,
      nowMs
    );
    self.postMessage({ type: 'qr_result', qrHit });
    return;
  }

  // Main real-time ArUco + Hybrid Tracking frame pass
  if (msg.type === 'frame') {
    const { buffer, width, height, nowMs, xrFallback } = msg;
    const data = new Uint8ClampedArray(buffer);
    const imageData = { data, width, height };
    const intrinsics = estimateIntrinsics(width, height, { focalScale, zoom, k1: undistortK1 });

    // Layer A: Fast session-isolated ArUco detection
    const rawMarkers = detector.detect(imageData);
    const validMarkers = [];
    const seenIds = new Set();
    for (let i = 0; i < rawMarkers.length; i++) {
      const m = rawMarkers[i];
      if (!markerLayout.byId.has(m.id) || seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      validMarkers.push({ id: m.id, corners: m.corners });
    }

    let result;
    if (validMarkers.length >= 1) {
      const worldPts = [];
      const imagePts = [];
      for (const m of validMarkers) {
        const meta = markerLayout.byId.get(m.id);
        for (let k = 0; k < 4; k++) {
          worldPts.push(meta.corners[k]);
          imagePts.push(m.corners[k]);
        }
      }
      const singleMeta =
        validMarkers.length === 1 ? markerLayout.byId.get(validMarkers[0].id) : null;

      const solved = solvePlanarPnP(
        worldPts,
        imagePts,
        intrinsics,
        hasEverLocked ? lastValidPose : null,
        singleMeta
      );

      if (solved) {
        if (wasFallback && lastOutputPos) {
          smoother.beginReacquireBlend(lastOutputPos, nowMs, 240);
        }
        const smoothed = hasEverLocked
          ? smoother.update(solved.pos, nowMs)
          : smoother.reset(solved.pos, nowMs);

        hasEverLocked = true;
        wasFallback = false;
        lastValidPose = solved;
        lastOutputPos = smoothed;
        flowImu.syncAnchor(smoothed, solved.R, nowMs);
        flowImu.pushFrame(data, width, height);

        result = {
          pos: smoothed,
          R: solved.R,
          mode: 'marker',
          markerCount: validMarkers.length,
          markers: validMarkers,
          rmsePx: solved.rmsePx,
          confidence: Math.min(1, 0.55 + validMarkers.length * 0.12),
        };
      }
    }

    // Layer B: Fallback when no valid session markers detected
    if (!result) {
      flowImu.pushFrame(data, width, height);

      if (!hasEverLocked) {
        result = {
          pos: lastOutputPos,
          R: null,
          mode: 'lost',
          markerCount: 0,
          markers: [],
          rmsePx: null,
          confidence: 0,
        };
      } else {
        wasFallback = true;
        if (xrFallback && xrFallback.pos) {
          const smoothed = smoother.update(xrFallback.pos, nowMs);
          lastOutputPos = smoothed;
          result = {
            pos: smoothed,
            R: null,
            mode: 'webxr',
            markerCount: 0,
            markers: [],
            rmsePx: null,
            confidence: xrFallback.confidence ?? 0.9,
          };
        } else {
          const flowFallback = flowImu.stepFallback(intrinsics, nowMs);
          const smoothed = smoother.update(flowFallback.pos, nowMs);
          lastOutputPos = smoothed;
          result = {
            pos: smoothed,
            R: null,
            mode: flowFallback.isStale ? 'lost' : 'flow_imu',
            markerCount: 0,
            markers: [],
            rmsePx: null,
            confidence: flowFallback.confidence,
          };
        }
      }
    }

    if (result && result.pos) {
      result.yawDeg = (Math.atan2(result.pos.x, Math.max(1, result.pos.z)) * 180) / Math.PI;
      result.pitchDeg = (Math.atan2(result.pos.y, Math.max(1, result.pos.z)) * 180) / Math.PI;
    }

    self.postMessage({
      type: 'result',
      width,
      height,
      result,
    });
  }
};
