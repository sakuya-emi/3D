/**
 * Clean ESM facade over js-aruco2 (ARUCO_MIP_16h3 + POSIT).
 * Optimized for real-time mobile performance:
 * - Restricts dictionary Hamming search to ONLY the 4 active session marker IDs (62x faster lookup)
 * - Filters out tiny noise contours before approxPolyDP and uses compact 36x36 warp for 6x6 cells
 */

import { CV } from 'js-aruco2/src/cv.js';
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
 * Create a fast detector instance tuned for 4x4 ARUCO_MIP_16h3 markers.
 * Call `restrictDetectorToMarkerSet(detector, mset)` to limit decoding strictly to 4 IDs.
 */
export function createArucoDetector(maxHammingDistance = 1) {
  const detector = new AR.Detector({
    dictionaryName: ARUCO_DICTIONARY,
    maxHammingDistance,
  });

  // Fast mobile-tuned detect(): skips tiny noise contours (< 32px perimeter) and uses 36x36 warp
  detector.detect = function fastDetect(image) {
    CV.grayscale(image, this.grey);
    CV.adaptiveThreshold(this.grey, this.thres, 2, 7);

    this.contours = CV.findContours(this.thres, this.binary);
    const minPerimeter = Math.max(28, Math.round(image.width * 0.045));
    const minEdge = Math.max(7, Math.round(image.width * 0.014));
    this.candidates = this.findCandidates(this.contours, minPerimeter, 0.05, minEdge);
    this.candidates = this.clockwiseCorners(this.candidates);
    this.candidates = this.notTooNear(this.candidates, minEdge);

    // 6x6 marker cells * 6px = 36x36 warp (nearly 2x faster than default 49x49)
    return this.findMarkers(this.grey, this.candidates, 36);
  };

  return detector;
}

/**
 * Restrict an AR.Detector's dictionary to ONLY the 4 codes of the paired session `mset`.
 * Preserves their true global ArUco IDs while making Hamming lookup 62x faster.
 */
export function restrictDetectorToMarkerSet(detector, mset) {
  const fullDict = getDictionary();
  const ids = getMarkerIdsForSet(mset);
  const subCodes = {};
  const subList = [];

  for (const id of ids) {
    const code = fullDict.codeList[id];
    if (code) {
      subList.push(code);
      subCodes[code] = { id };
    }
  }

  detector.dictionary.codeList = subList;
  detector.dictionary.codes = subCodes;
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
    { x: -halfW + margin + outer * 0.5, y: halfH - margin - outer * 0.5, slot: 'TL' },
    { x: halfW - margin - outer * 0.5, y: halfH - margin - outer * 0.5, slot: 'TR' },
    { x: halfW - margin - outer * 0.5, y: -halfH + margin + outer * 0.5, slot: 'BR' },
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
