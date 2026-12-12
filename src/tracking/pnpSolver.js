/**
 * Planar Perspective-n-Point (PnP) + POSIT pose estimator for coplanar points (z = 0).
 *
 * Coordinate systems (both Right-Handed, units in millimeters):
 *   Display World Frame:
 *     Origin (0, 0, 0) at center of Display screen
 *     +X right, +Y up, +Z out of screen toward camera
 *   Camera Frame:
 *     Origin at camera optical center
 *     +X right, +Y down (image v), +Z forward along optical axis
 *
 * Relation:
 *   P_cam = R * P_world + t   (with R orthonormal, det(R) = +1, t_z > 0)
 *   Camera position in Display World Frame:
 *     E_world = -R^T * t
 */

import { POS } from '../shared/aruco.js';

/**
 * Estimate camera pinhole intrinsics from frame dimensions, focal scale, hardware zoom,
 * and radial undistortion coefficient `k1` (> 0 corrects barrel/fisheye distortion).
 */
export function estimateIntrinsics(width, height, { focalScale = 0.78, zoom = 1.0, k1 = 0.06 } = {}) {
  const f = Math.max(width, height) * focalScale * Math.max(1.0, zoom || 1.0);
  return {
    fx: f,
    fy: f,
    cx: width * 0.5,
    cy: height * 0.5,
    k1: Number.isFinite(k1) ? k1 : 0,
    width,
    height,
  };
}

/**
 * Undistort a normalized image point (xd, yd) using radial polynomial model.
 * Positive k1 pushes fisheye/barrel-compressed edge pixels outward toward ideal pinhole rays.
 */
export function undistortNormalized(xd, yd, k1 = 0) {
  if (!k1 || Math.abs(k1) < 1e-5) {
    return { x: xd, y: yd };
  }
  const r2 = xd * xd + yd * yd;
  const k2 = k1 > 0 ? 0.22 * k1 * k1 : 0;
  const factor = Math.max(0.55, Math.min(2.2, 1 + k1 * r2 + k2 * r2 * r2));
  return { x: xd * factor, y: yd * factor };
}

/**
 * Solve camera 3D pose from N >= 4 coplanar world points (z = 0) and 2D image pixels.
 * Evaluates multiple initializations (DLT Homography, planar mirror-flipped normal,
 * temporal prevPose warm-start, and POSIT dual solutions) to completely eliminate
 * planar pose ambiguity flips even at long distances or with 1-2 visible markers.
 */
export function solvePlanarPnP(worldPts, imagePts, intrinsics, prevPose = null, singleMarkerMeta = null) {
  const n = worldPts.length;
  if (n < 4 || imagePts.length !== n) return null;

  const k1 = intrinsics.k1 || 0;

  // Normalize & radially undistort image points to ideal pinhole plane (x_c/z_c, y_c/z_c)
  const normImg = new Array(n);
  const undistortedPx = new Array(n);
  for (let i = 0; i < n; i++) {
    const xd = (imagePts[i].x - intrinsics.cx) / intrinsics.fx;
    const yd = (imagePts[i].y - intrinsics.cy) / intrinsics.fy;
    const u = undistortNormalized(xd, yd, k1);
    normImg[i] = u;
    undistortedPx[i] = {
      x: intrinsics.cx + u.x * intrinsics.fx,
      y: intrinsics.cy + u.y * intrinsics.fy,
    };
  }

  // 1. Normalized DLT Homography H: normImg ~ H * [X, Y, 1]^T
  const H = computeNormalizedHomography(worldPts, normImg);
  if (!H) return null;

  // 2. Decompose H into initial (R, t)
  const initPose = decomposeHomographyToPose(H, worldPts);
  if (!initPose) return null;

  const candidates = [];

  // Candidate A: Direct Homography -> Levenberg-Marquardt
  const refinedMain = refinePoseLM(worldPts, normImg, initPose.R, initPose.t, intrinsics, 10);
  if (refinedMain && isPosePlausible(refinedMain)) {
    candidates.push(refinedMain);
  }

  // Candidate B: Temporal warm-start from previous frame's (R, t) to lock onto the true planar branch
  if (prevPose && prevPose.R && prevPose.t) {
    const refinedPrev = refinePoseLM(worldPts, normImg, prevPose.R, prevPose.t, intrinsics, 10);
    if (refinedPrev && isPosePlausible(refinedPrev)) {
      candidates.push(refinedPrev);
    }
  }

  // Candidate C: Mirror-flipped planar ambiguity branch (reflecting screen normal tilt across viewing ray)
  const flipped = makeMirrorBranchPose(initPose.R, initPose.t);
  if (flipped) {
    const refinedFlip = refinePoseLM(worldPts, normImg, flipped.R, flipped.t, intrinsics, 10);
    if (refinedFlip && isPosePlausible(refinedFlip)) {
      candidates.push(refinedFlip);
    }
  }

  // Candidate D: For single-marker (4 corners), also evaluate js-aruco2 POSIT dual solutions
  if (n === 4 && singleMarkerMeta) {
    const positCandidates = evaluatePositCandidates(undistortedPx, intrinsics, singleMarkerMeta);
    for (const pc of positCandidates) {
      const refined = refinePoseLM(worldPts, normImg, pc.R, pc.t, intrinsics, 8);
      if (refined && isPosePlausible(refined)) {
        candidates.push(refined);
      }
    }
  }

  if (candidates.length === 0) return null;

  // 3. Select best candidate: favor low reprojection error while strongly preferring temporal continuity
  //    whenever two planar ambiguity minima have close reprojection errors.
  let best = candidates[0];
  if (candidates.length > 1) {
    let minRmse = Infinity;
    for (const c of candidates) {
      if (c.rmsePx < minRmse) minRmse = c.rmsePx;
    }

    let bestScore = Infinity;
    for (const c of candidates) {
      let score = c.rmsePx * 2.5;
      if (c.rmsePx > minRmse + 2.0) {
        score += (c.rmsePx - minRmse) * 6.0;
      }
      if (prevPose && prevPose.pos) {
        const distMm = Math.hypot(
          c.pos.x - prevPose.pos.x,
          c.pos.y - prevPose.pos.y,
          c.pos.z - prevPose.pos.z
        );
        score += distMm * 0.04;
      }
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
  }

  best.yawDeg = (Math.atan2(best.pos.x, Math.max(1, best.pos.z)) * 180) / Math.PI;
  best.pitchDeg = (Math.atan2(best.pos.y, Math.max(1, best.pos.z)) * 180) / Math.PI;
  return best;
}

/**
 * Construct the alternate planar pose-ambiguity branch by reflecting the plane's tilt
 * across the camera-to-plane viewing ray (approximate Schweighofer-Pinz second minimum).
 */
function makeMirrorBranchPose(R, t) {
  const tl = Math.hypot(t[0], t[1], t[2]);
  if (tl < 1e-4) return null;
  // Unit viewing ray from camera to plane center
  const vx = t[0] / tl, vy = t[1] / tl, vz = t[2] / tl;
  // Plane normal in camera frame is column 2 of R: n = [R[0][2], R[1][2], R[2][2]]
  const nx = R[0][2], ny = R[1][2], nz = R[2][2];
  // Reflect n across v: n' = 2*(n·v)*v - n
  const nv = nx * vx + ny * vy + nz * vz;
  const n2 = [2 * nv * vx - nx, 2 * nv * vy - ny, 2 * nv * vz - nz];

  // Rotate R by minimal rotation mapping n -> n2
  const axis = cross3([nx, ny, nz], n2);
  const sinA = Math.hypot(axis[0], axis[1], axis[2]);
  const cosA = dot3([nx, ny, nz], n2);
  if (sinA < 1e-5) return null;
  const angle = Math.atan2(sinA, cosA);
  const dR = rodrigues(
    (axis[0] / sinA) * angle,
    (axis[1] / sinA) * angle,
    (axis[2] / sinA) * angle
  );
  const Rflip = mat3Mul(dR, R);
  return { R: Rflip, t: [...t] };
}

/**
 * Estimate initial 3D camera pose from the 4 corners of a scanned QR code on the Display.
 * Assumes QR code is centered at (0, 0, 0) on the Display with physical side length `qrSizeMm`.
 */
export function estimatePoseFromQR(qrLocation, qrSizeMm, intrinsics) {
  if (!qrLocation || !qrSizeMm || qrSizeMm <= 5) return null;
  const half = qrSizeMm * 0.5;
  const worldPts = [
    { x: -half, y: half, z: 0 },  // TL
    { x: half, y: half, z: 0 },   // TR
    { x: half, y: -half, z: 0 },  // BR
    { x: -half, y: -half, z: 0 }, // BL
  ];
  const imagePts = [
    qrLocation.topLeftCorner,
    qrLocation.topRightCorner,
    qrLocation.bottomRightCorner,
    qrLocation.bottomLeftCorner,
  ];
  return solvePlanarPnP(worldPts, imagePts, intrinsics, null, {
    center: { x: 0, y: 0, z: 0 },
    blackSizeMm: qrSizeMm,
  });
}

function evaluatePositCandidates(imagePts, intrinsics, markerMeta) {
  const results = [];
  try {
    const posit = new POS.Posit(markerMeta.blackSizeMm, intrinsics.fx);
    // POSIT expects image coordinates centered at principal point with +Y UP
    const centeredPts = imagePts.map((pt) => ({
      x: pt.x - intrinsics.cx,
      y: intrinsics.cy - pt.y,
    }));
    const pose = posit.pose(centeredPts);
    if (!pose) return results;

    const pairs = [
      { rot: pose.bestRotation, trans: pose.bestTranslation },
      { rot: pose.alternativeRotation, trans: pose.alternativeTranslation },
    ];

    for (const { rot, trans } of pairs) {
      if (!rot || !trans || !Number.isFinite(trans[2]) || trans[2] <= 10) continue;
      // Convert POSIT (+Y up camera) to our camera frame (+Y down: negate row 1 of R and t_y)
      // Also account for marker center offset (cx, cy, 0) in Display World frame:
      // P_cam = R * (P_world - center) + t_marker = R * P_world + (t_marker - R * center)
      const Rraw = [
        [rot[0][0], rot[0][1], rot[0][2]],
        [-rot[1][0], -rot[1][1], -rot[1][2]],
        [rot[2][0], rot[2][1], rot[2][2]],
      ];
      // Ensure right-handed det(R) = +1 by adjusting column 2 = col0 x col1
      const R = orthonormalizeRotation(
        [Rraw[0][0], Rraw[1][0], Rraw[2][0]],
        [Rraw[0][1], Rraw[1][1], Rraw[2][1]]
      );
      if (!R) continue;
      const tMarker = [trans[0], -trans[1], trans[2]];
      const c = markerMeta.center;
      const t = [
        tMarker[0] - (R[0][0] * c.x + R[0][1] * c.y),
        tMarker[1] - (R[1][0] * c.x + R[1][1] * c.y),
        tMarker[2] - (R[2][0] * c.x + R[2][1] * c.y),
      ];
      if (t[2] > 20) {
        results.push({ R, t });
      }
    }
  } catch {
    // Fallback gracefully to main homography solution
  }
  return results;
}

function isPosePlausible(pose) {
  if (!pose || !pose.pos) return false;
  const { x, y, z } = pose.pos;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  if (z < 40 || z > 3500) return false;
  if (Math.abs(x) > 2500 || Math.abs(y) > 2500) return false;
  if (pose.rmsePx > 18) return false;
  return true;
}

/**
 * Hartley-normalized 2D Homography (DLT) via Jacobi eigendecomposition of 9x9 A^T A.
 */
function computeNormalizedHomography(srcPts, dstPts) {
  const n = srcPts.length;
  const normSrc = normalize2D(srcPts);
  const normDst = normalize2D(dstPts);
  if (!normSrc || !normDst) return null;

  // Accumulate symmetric 9x9 matrix M = A^T * A
  const M = new Float64Array(81);
  const row1 = new Float64Array(9);
  const row2 = new Float64Array(9);

  for (let i = 0; i < n; i++) {
    const X = normSrc.pts[i].x;
    const Y = normSrc.pts[i].y;
    const u = normDst.pts[i].x;
    const v = normDst.pts[i].y;

    row1[0] = -X; row1[1] = -Y; row1[2] = -1;
    row1[3] = 0;  row1[4] = 0;  row1[5] = 0;
    row1[6] = u * X; row1[7] = u * Y; row1[8] = u;

    row2[0] = 0;  row2[1] = 0;  row2[2] = 0;
    row2[3] = -X; row2[4] = -Y; row2[5] = -1;
    row2[6] = v * X; row2[7] = v * Y; row2[8] = v;

    for (let r = 0; r < 9; r++) {
      const a1 = row1[r];
      const a2 = row2[r];
      const base = r * 9;
      for (let c = r; c < 9; c++) {
        M[base + c] += a1 * row1[c] + a2 * row2[c];
      }
    }
  }
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < r; c++) {
      M[r * 9 + c] = M[c * 9 + r];
    }
  }

  const h = jacobiSmallestEigenvector(M, 9);
  if (!h) return null;

  // Un-normalize: H = T_dst^-1 * H_norm * T_src
  const Hn = [
    [h[0], h[1], h[2]],
    [h[3], h[4], h[5]],
    [h[6], h[7], h[8]],
  ];

  const Tsrc = normSrc.T;
  const TdstInv = normDst.Tinv;
  const tmp = mat3Mul(Hn, Tsrc);
  return mat3Mul(TdstInv, tmp);
}

function normalize2D(pts) {
  const n = pts.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += pts[i].x;
    my += pts[i].y;
  }
  mx /= n;
  my /= n;

  let avgDist = 0;
  for (let i = 0; i < n; i++) {
    avgDist += Math.hypot(pts[i].x - mx, pts[i].y - my);
  }
  avgDist /= n;
  if (avgDist < 1e-9) return null;

  const s = Math.SQRT2 / avgDist;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = { x: (pts[i].x - mx) * s, y: (pts[i].y - my) * s };
  }

  const T = [
    [s, 0, -s * mx],
    [0, s, -s * my],
    [0, 0, 1],
  ];
  const invS = 1 / s;
  const Tinv = [
    [invS, 0, mx],
    [0, invS, my],
    [0, 0, 1],
  ];

  return { pts: out, T, Tinv };
}

/**
 * Decompose normalized Homography H (K^-1 already applied) into rotation R and translation t.
 */
function decomposeHomographyToPose(H, worldPts) {
  // Check cheirality: points should have positive depth
  let signSum = 0;
  for (let i = 0; i < worldPts.length; i++) {
    signSum += H[2][0] * worldPts[i].x + H[2][1] * worldPts[i].y + H[2][2];
  }
  const sign = signSum >= 0 ? 1 : -1;

  const h1 = [sign * H[0][0], sign * H[1][0], sign * H[2][0]];
  const h2 = [sign * H[0][1], sign * H[1][1], sign * H[2][1]];
  const h3 = [sign * H[0][2], sign * H[1][2], sign * H[2][2]];

  const n1 = Math.hypot(h1[0], h1[1], h1[2]);
  const n2 = Math.hypot(h2[0], h2[1], h2[2]);
  if (n1 < 1e-9 || n2 < 1e-9) return null;

  const scale = 2.0 / (n1 + n2);
  const r1 = [h1[0] * scale, h1[1] * scale, h1[2] * scale];
  const r2 = [h2[0] * scale, h2[1] * scale, h2[2] * scale];
  const t = [h3[0] * scale, h3[1] * scale, h3[2] * scale];

  if (t[2] <= 0) return null;

  const R = orthonormalizeRotation(r1, r2);
  if (!R) return null;

  return { R, t };
}

/**
 * Project approximate rotation columns [r1, r2, r1 x r2] to nearest proper rotation matrix SO(3)
 * via Newton-Schulz polar decomposition.
 */
export function orthonormalizeRotation(r1, r2) {
  const r3 = cross3(r1, r2);
  let R = [
    [r1[0], r2[0], r3[0]],
    [r1[1], r2[1], r3[1]],
    [r1[2], r2[2], r3[2]],
  ];

  // Iterative polar decomposition R_{k+1} = 0.5 * (R_k + (R_k^-1)^T)
  for (let iter = 0; iter < 5; iter++) {
    const inv = mat3Inv(R);
    if (!inv) break;
    const next = [
      [0.5 * (R[0][0] + inv[0][0]), 0.5 * (R[0][1] + inv[1][0]), 0.5 * (R[0][2] + inv[2][0])],
      [0.5 * (R[1][0] + inv[0][1]), 0.5 * (R[1][1] + inv[1][1]), 0.5 * (R[1][2] + inv[2][1])],
      [0.5 * (R[2][0] + inv[0][2]), 0.5 * (R[2][1] + inv[1][2]), 0.5 * (R[2][2] + inv[2][2])],
    ];
    R = next;
  }

  // Enforce exact orthonormal columns & det = +1 via final Gram-Schmidt
  let c0 = normalize3([R[0][0], R[1][0], R[2][0]]);
  let c1 = [R[0][1], R[1][1], R[2][1]];
  const d01 = dot3(c0, c1);
  c1 = normalize3([c1[0] - d01 * c0[0], c1[1] - d01 * c0[1], c1[2] - d01 * c0[2]]);
  const c2 = cross3(c0, c1);

  return [
    [c0[0], c1[0], c2[0]],
    [c0[1], c1[1], c2[1]],
    [c0[2], c1[2], c2[2]],
  ];
}

/**
 * 6-DOF Levenberg-Marquardt PnP refiner minimizing geometric reprojection error.
 * Parameterization: left-multiplicative Lie algebra update R <- exp([w]_x) * R, t <- t + dt.
 */
function refinePoseLM(worldPts, normImg, initR, initT, intrinsics, maxIters = 10) {
  let R = [
    [...initR[0]],
    [...initR[1]],
    [...initR[2]],
  ];
  let t = [...initT];
  let lambda = 1e-3;
  let cost = computeNormalizedCost(worldPts, normImg, R, t);

  const n = worldPts.length;
  const JtJ = new Float64Array(36);
  const Jtr = new Float64Array(6);

  for (let iter = 0; iter < maxIters; iter++) {
    JtJ.fill(0);
    Jtr.fill(0);

    for (let i = 0; i < n; i++) {
      const X = worldPts[i].x;
      const Y = worldPts[i].y;
      const Z = worldPts[i].z || 0;

      // Point in camera coordinates: P = R * Pw + t
      const rx = R[0][0] * X + R[0][1] * Y + R[0][2] * Z;
      const ry = R[1][0] * X + R[1][1] * Y + R[1][2] * Z;
      const rz = R[2][0] * X + R[2][1] * Y + R[2][2] * Z;

      const px = rx + t[0];
      const py = ry + t[1];
      const pz = rz + t[2];
      if (pz <= 1e-4) return null;

      const invZ = 1.0 / pz;
      const invZ2 = invZ * invZ;
      const uPred = px * invZ;
      const vPred = py * invZ;

      const ex = uPred - normImg[i].x;
      const ey = vPred - normImg[i].y;

      // dP / dw = -[R*Pw]_x  (since R' = (I + [w]_x) R => dP = w x (R*Pw) = -[r]_x w)
      // d(px/pz)/dP = [1/pz, 0, -px/pz^2]
      // d(py/pz)/dP = [0, 1/pz, -py/pz^2]
      // Let r = (rx, ry, rz):
      //   dP/dw_x = (0, -rz, ry)
      //   dP/dw_y = (rz, 0, -rx)
      //   dP/dw_z = (-ry, rx, 0)
      const jx0 = -px * ry * invZ2;
      const jx1 = (rz * pz + px * rx) * invZ2;
      const jx2 = -ry * invZ;
      const jx3 = invZ;
      const jx4 = 0;
      const jx5 = -px * invZ2;

      const jy0 = (-rz * pz - py * ry) * invZ2;
      const jy1 = py * rx * invZ2;
      const jy2 = rx * invZ;
      const jy3 = 0;
      const jy4 = invZ;
      const jy5 = -py * invZ2;

      const jx = [jx0, jx1, jx2, jx3, jx4, jx5];
      const jy = [jy0, jy1, jy2, jy3, jy4, jy5];

      for (let a = 0; a < 6; a++) {
        Jtr[a] += jx[a] * ex + jy[a] * ey;
        for (let b = a; b < 6; b++) {
          JtJ[a * 6 + b] += jx[a] * jx[b] + jy[a] * jy[b];
        }
      }
    }

    // Symmetrize & damp diagonal
    const A = new Float64Array(36);
    const rhs = new Float64Array(6);
    for (let a = 0; a < 6; a++) {
      rhs[a] = -Jtr[a];
      for (let b = 0; b < 6; b++) {
        const val = b >= a ? JtJ[a * 6 + b] : JtJ[b * 6 + a];
        A[a * 6 + b] = a === b ? val * (1 + lambda) + lambda * 1e-6 : val;
      }
    }

    const delta = solveLinear6x6(A, rhs);
    if (!delta) break;

    const dR = rodrigues(delta[0], delta[1], delta[2]);
    const candR = mat3Mul(dR, R);
    const candT = [t[0] + delta[3], t[1] + delta[4], t[2] + delta[5]];

    const newCost = computeNormalizedCost(worldPts, normImg, candR, candT);
    if (newCost < cost && candT[2] > 10) {
      R = candR;
      t = candT;
      const improvement = cost - newCost;
      cost = newCost;
      lambda = Math.max(1e-6, lambda * 0.35);
      if (improvement < 1e-12) break;
    } else {
      lambda = Math.min(1e4, lambda * 5.0);
    }
  }

  // Camera position in Display World Frame: E_world = -R^T * t
  const ex = -(R[0][0] * t[0] + R[1][0] * t[1] + R[2][0] * t[2]);
  const ey = -(R[0][1] * t[0] + R[1][1] * t[1] + R[2][1] * t[2]);
  const ez = -(R[0][2] * t[0] + R[1][2] * t[1] + R[2][2] * t[2]);

  // Compute reprojection RMSE in pixels
  const rmsePx = Math.sqrt(cost / n) * ((intrinsics.fx + intrinsics.fy) * 0.5);

  return {
    pos: { x: ex, y: ey, z: ez },
    R,
    t,
    rmsePx,
  };
}

function computeNormalizedCost(worldPts, normImg, R, t) {
  let sum = 0;
  for (let i = 0; i < worldPts.length; i++) {
    const X = worldPts[i].x;
    const Y = worldPts[i].y;
    const Z = worldPts[i].z || 0;
    const px = R[0][0] * X + R[0][1] * Y + R[0][2] * Z + t[0];
    const py = R[1][0] * X + R[1][1] * Y + R[1][2] * Z + t[1];
    const pz = R[2][0] * X + R[2][1] * Y + R[2][2] * Z + t[2];
    if (pz <= 1e-4) return 1e12;
    const dx = px / pz - normImg[i].x;
    const dy = py / pz - normImg[i].y;
    sum += dx * dx + dy * dy;
  }
  return sum;
}

/**
 * Rodrigues rotation matrix for small/arbitrary axis-angle vector (wx, wy, wz).
 */
export function rodrigues(wx, wy, wz) {
  const theta = Math.hypot(wx, wy, wz);
  if (theta < 1e-8) {
    return [
      [1, -wz, wy],
      [wz, 1, -wx],
      [-wy, wx, 1],
    ];
  }
  const kx = wx / theta;
  const ky = wy / theta;
  const kz = wz / theta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const v = 1 - c;
  return [
    [c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s],
    [ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s],
    [kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v],
  ];
}

/**
 * Cyclic Jacobi eigensolver for small symmetric NxN matrix; returns eigenvector of smallest eigenvalue.
 */
function jacobiSmallestEigenvector(mat, n) {
  const A = new Float64Array(mat);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;

  for (let sweep = 0; sweep < 30; sweep++) {
    let maxOff = 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q];
        const absApq = Math.abs(apq);
        if (absApq > maxOff) maxOff = absApq;
        if (absApq < 1e-14) continue;

        const app = A[p * n + p];
        const aqq = A[q * n + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * n + p] = app - t * apq;
        A[q * n + q] = aqq + t * apq;
        A[p * n + q] = 0;
        A[q * n + p] = 0;

        for (let r = 0; r < n; r++) {
          if (r === p || r === q) continue;
          const arp = A[r * n + p];
          const arq = A[r * n + q];
          const nrp = c * arp - s * arq;
          const nrq = s * arp + c * arq;
          A[r * n + p] = nrp;
          A[p * n + r] = nrp;
          A[r * n + q] = nrq;
          A[q * n + r] = nrq;
        }

        for (let r = 0; r < n; r++) {
          const vrp = V[r * n + p];
          const vrq = V[r * n + q];
          V[r * n + p] = c * vrp - s * vrq;
          V[r * n + q] = s * vrp + c * vrq;
        }
      }
    }
    if (maxOff < 1e-12) break;
  }

  let minIdx = 0;
  let minVal = A[0];
  for (let i = 1; i < n; i++) {
    if (A[i * n + i] < minVal) {
      minVal = A[i * n + i];
      minIdx = i;
    }
  }

  const vec = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    vec[r] = V[r * n + minIdx];
  }
  return vec;
}

function solveLinear6x6(A, b) {
  const n = 6;
  const M = new Float64Array(A);
  const x = new Float64Array(b);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col * n + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * n + col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-14) return null;

    if (pivotRow !== col) {
      for (let c = col; c < n; c++) {
        const tmp = M[col * n + c];
        M[col * n + c] = M[pivotRow * n + c];
        M[pivotRow * n + c] = tmp;
      }
      const tmpB = x[col];
      x[col] = x[pivotRow];
      x[pivotRow] = tmpB;
    }

    const pivot = M[col * n + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * n + col] / pivot;
      for (let c = col + 1; c < n; c++) {
        M[r * n + c] -= factor * M[col * n + c];
      }
      x[r] -= factor * x[col];
    }
  }

  for (let r = n - 1; r >= 0; r--) {
    let sum = x[r];
    for (let c = r + 1; c < n; c++) {
      sum -= M[r * n + c] * x[c];
    }
    x[r] = sum / M[r * n + r];
  }
  return x;
}

export function mat3Mul(A, B) {
  return [
    [
      A[0][0] * B[0][0] + A[0][1] * B[1][0] + A[0][2] * B[2][0],
      A[0][0] * B[0][1] + A[0][1] * B[1][1] + A[0][2] * B[2][1],
      A[0][0] * B[0][2] + A[0][1] * B[1][2] + A[0][2] * B[2][2],
    ],
    [
      A[1][0] * B[0][0] + A[1][1] * B[1][0] + A[1][2] * B[2][0],
      A[1][0] * B[0][1] + A[1][1] * B[1][1] + A[1][2] * B[2][1],
      A[1][0] * B[0][2] + A[1][1] * B[1][2] + A[1][2] * B[2][2],
    ],
    [
      A[2][0] * B[0][0] + A[2][1] * B[1][0] + A[2][2] * B[2][0],
      A[2][0] * B[0][1] + A[2][1] * B[1][1] + A[2][2] * B[2][1],
      A[2][0] * B[0][2] + A[2][1] * B[1][2] + A[2][2] * B[2][2],
    ],
  ];
}

function mat3Inv(m) {
  const a = m[0][0], b = m[0][1], c = m[0][2];
  const d = m[1][0], e = m[1][1], f = m[1][2];
  const g = m[2][0], h = m[2][1], i = m[2][2];

  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const det = a * c00 + b * c01 + c * c02;
  if (Math.abs(det) < 1e-12) return null;
  const invDet = 1.0 / det;

  return [
    [c00 * invDet, (c * h - b * i) * invDet, (b * f - c * e) * invDet],
    [c01 * invDet, (a * i - c * g) * invDet, (c * d - a * f) * invDet],
    [c02 * invDet, (b * g - a * h) * invDet, (a * e - b * d) * invDet],
  ];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalize3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
