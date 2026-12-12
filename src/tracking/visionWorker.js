/**
 * Dedicated Web Worker for Computer Vision (ArUco detection + jsQR + Planar PnP + Optical Flow).
 * Keeps the main UI thread, camera preview, WebRTC transport, and MediaRecorder silky smooth at 60fps.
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
  qrSizeMm: 46,
};
let markerLayout = getSessionMarkerWorldLayout(displayConfig);
restrictDetectorToMarkerSet(detector, displayConfig.mset);

let wasFallback = false;
let hasEverLocked = false;
let lastValidPose = { pos: { ...DEFAULT_CAMERA_POSE }, R: null, rmsePx: 0 };
let lastOutputPos = { ...DEFAULT_CAMERA_POSE };
let lastQrScanMs = 0;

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
    const url = new URL(raw, baseHref || 'https://localhost/');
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

  if (msg.type === 'frame') {
    const { buffer, width, height, qrScanning, baseHref, nowMs, xrFallback } = msg;
    const data = new Uint8ClampedArray(buffer);
    const imageData = { data, width, height };
    const intrinsics = estimateIntrinsics(width, height, { focalScale, zoom, k1: undistortK1 });

    let qrHit = null;

    // 1. Optional QR scan + 4-corner initial 3D calibration (throttled ~8Hz)
    if (qrScanning && nowMs - lastQrScanMs >= 120) {
      lastQrScanMs = nowMs;
      const code = jsQR(data, width, height, { inversionAttempts: 'dontInvert' });
      if (code && code.data) {
        const parsed = parsePairingUrl(code.data, baseHref);
        if (parsed) {
          updateConfig({
            widthMm: parsed.widthMm,
            heightMm: parsed.heightMm,
            mset: parsed.mset,
            markerSizeMm: parsed.markerSizeMm,
            markerMarginMm: parsed.markerMarginMm,
            qrSizeMm: parsed.qrSizeMm,
          });
          const qrSizeMm = parsed.qrSizeMm || Math.min(parsed.widthMm, parsed.heightMm) * 0.65;
          const calibPose = estimatePoseFromQR(code.location, qrSizeMm, intrinsics);
          if (calibPose) {
            hasEverLocked = true;
            lastValidPose = calibPose;
            lastOutputPos = smoother.reset(calibPose.pos, nowMs);
            flowImu.syncAnchor(calibPose.pos, calibPose.R, nowMs);
          }
          qrHit = {
            ...parsed,
            calibPos: calibPose?.pos || null,
            calibR: calibPose?.R || null,
          };
        }
      }
    }

    // 2. Layer A: Fast session-isolated ArUco detection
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
        // Only keep latest grayscale reference when locked so fallback handoff has 1 fresh frame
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

    // 3. Layer B: Fallback when no valid session markers detected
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
      qrHit,
      result,
    });
  }
};
