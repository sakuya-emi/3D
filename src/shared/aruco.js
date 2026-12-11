/**
 * Clean ESM facade over js-aruco2 (ARUCO_MIP_16h3 + POSIT).
 * Provides marker SVG generation, filtered detection for session-specific IDs,
 * and exact 3D world-space corner coordinates on the Display plane (z = 0, mm).
 */

import 'js-aruco2/src/cv.js';
import { AR } from 'js-aruco2/src/aruco.js';
import 'js-aruco2/src/dictionaries/aruco_mip_16h3.js';
import 'js-aruco2/src/svd.js';
import { POS } from 'js-aruco2/src/posit1.js';
import { ARUCO_DICTIONARY, getMarkerIdsForSet } from './config.js';

let sharedDictionary = null;

export function getDictionary() {
  if (!sharedDictionary) {
    sharedDictionary = new AR.Dictionary(ARUCO_DICTIONARY);
  }
  return sharedDictionary;
}

/**
 * Create a dedicated detector instance tuned for 4x4 ARUCO_MIP_16h3 markers.
 */
export function createArucoDetector(maxHammingDistance = 1) {
  return new AR.Detector({
    dictionaryName: ARUCO_DICTIONARY,
    maxHammingDistance,
  });
}

export { AR, POS };

/**
 * Generate crisp SVG string for an ArUco marker ID with optional contrast/opacity styling.
 * In ARUCO_MIP_16h3:
 * - Data bits: 4x4
 * - Black border: 6x6 units (coordinates 1..7)
 * - Outer white quiet zone: 8x8 units (coordinates 0..8)
 * Therefore, black square side = (6 / 8) * outerSize = 0.75 * outerSize.
 */
export function generateMarkerSVG(id, { lightColor = '#ffffff', darkColor = '#000000' } = {}) {
  const dict = getDictionary();
  const code = dict.codeList[id];
  if (code == null) {
    throw new Error(`Invalid ArUco ID ${id} for ${ARUCO_DICTIONARY}`);
  }
  const bits = dict.markSize - 2; // 4
  const total = bits + 4; // 8 (quiet zone + border + 4x4 data)
  let rects = `<rect x="0" y="0" width="${total}" height="${total}" fill="${lightColor}"/>`;
  rects += `<rect x="1" y="1" width="${bits + 2}" height="${bits + 2}" fill="${darkColor}"/>`;
  for (let y = 0; y < bits; y++) {
    for (let x = 0; x < bits; x++) {
      if (code[y * bits + x] === '1') {
        rects += `<rect x="${x + 2}" y="${y + 2}" width="1" height="1" fill="${lightColor}"/>`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">${rects}</svg>`;
}

/**
 * Compute the exact 3D world-space corners (mm, z = 0) of the 4 corner ArUco markers'
 * BLACK squares in Display coordinates (+X right, +Y up, +Z out of screen).
 *
 * Corner order matches js-aruco2 clockwise image convention:
 *   0: Top-Left, 1: Top-Right, 2: Bottom-Right, 3: Bottom-Left
 */
export function getSessionMarkerWorldLayout({ widthMm, heightMm, markerSizeMm, markerMarginMm, mset }) {
  const ids = getMarkerIdsForSet(mset); // [TL, TR, BR, BL]
  const outer = markerSizeMm;
  const blackSize = outer * 0.75; // 6/8 of outer SVG box
  const halfBlack = blackSize * 0.5;
  const margin = markerMarginMm;

  const halfW = widthMm * 0.5;
  const halfH = heightMm * 0.5;

  const centers = [
    // TL
    { x: -halfW + margin + outer * 0.5, y: halfH - margin - outer * 0.5, slot: 'TL' },
    // TR
    { x: halfW - margin - outer * 0.5, y: halfH - margin - outer * 0.5, slot: 'TR' },
    // BR
    { x: halfW - margin - outer * 0.5, y: -halfH + margin + outer * 0.5, slot: 'BR' },
    // BL
    { x: -halfW + margin + outer * 0.5, y: -halfH + margin + outer * 0.5, slot: 'BL' },
  ];

  const byId = new Map();
  for (let i = 0; i < 4; i++) {
    const id = ids[i];
    const c = centers[i];
    byId.set(id, {
      id,
      slot: c.slot,
      center: { x: c.x, y: c.y, z: 0 },
      blackSizeMm: blackSize,
      corners: [
        { x: c.x - halfBlack, y: c.y + halfBlack, z: 0 }, // 0: TL
        { x: c.x + halfBlack, y: c.y + halfBlack, z: 0 }, // 1: TR
        { x: c.x + halfBlack, y: c.y - halfBlack, z: 0 }, // 2: BR
        { x: c.x - halfBlack, y: c.y - halfBlack, z: 0 }, // 3: BL
      ],
    });
  }

  return { ids, byId, blackSizeMm: blackSize };
}
