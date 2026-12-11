/**
 * Renders the 4 session-specific tiny ArUco markers at the exact corners of the Display viewport.
 * Sizes and margins are converted from physical millimeters (mm) to CSS pixels so Camera PnP
 * matches the rendered pixels with sub-millimeter geometric accuracy.
 */

import { generateMarkerSVG } from '../shared/aruco.js';
import { getMarkerIdsForSet } from '../shared/config.js';

const SLOTS = [
  { key: 'tl', className: 'aruco-corner aruco-tl' },
  { key: 'tr', className: 'aruco-corner aruco-tr' },
  { key: 'br', className: 'aruco-corner aruco-br' },
  { key: 'bl', className: 'aruco-corner aruco-bl' },
];

export class MarkerOverlay {
  constructor(containerEl) {
    this.container = containerEl;
    this.nodes = [];
    this.currentMset = null;

    for (const slot of SLOTS) {
      const el = document.createElement('div');
      el.className = slot.className;
      el.dataset.slot = slot.key;
      this.container.appendChild(el);
      this.nodes.push(el);
    }
  }

  update({ widthMm, heightMm, markerSizeMm, markerMarginMm, markerContrast, markersVisible, mset }) {
    this.container.style.display = markersVisible ? 'block' : 'none';
    if (!markersVisible) return;

    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const pxPerMmX = vw / Math.max(20, widthMm);
    const pxPerMmY = vh / Math.max(20, heightMm);
    const pxPerMm = (pxPerMmX + pxPerMmY) * 0.5;

    const sizePx = Math.max(24, Math.round(markerSizeMm * pxPerMm));
    const marginPx = Math.max(2, Math.round(markerMarginMm * pxPerMm));

    // Map contrast (0.35..1.0) to light gray -> pure white so user can tone down corner glare
    const c = Math.max(0.35, Math.min(1.0, markerContrast ?? 0.92));
    const lightVal = Math.round(130 + c * 125); // 174..255
    const darkVal = Math.round((1 - c) * 24);   // 15..0
    const lightColor = `rgb(${lightVal},${lightVal},${lightVal})`;
    const darkColor = `rgb(${darkVal},${darkVal},${darkVal})`;

    const ids = getMarkerIdsForSet(mset);
    for (let i = 0; i < 4; i++) {
      const node = this.nodes[i];
      node.style.width = `${sizePx}px`;
      node.style.height = `${sizePx}px`;
      node.style.opacity = String(0.65 + c * 0.35);

      if (i === 0) {
        node.style.top = `${marginPx}px`;
        node.style.left = `${marginPx}px`;
      } else if (i === 1) {
        node.style.top = `${marginPx}px`;
        node.style.right = `${marginPx}px`;
      } else if (i === 2) {
        node.style.bottom = `${marginPx}px`;
        node.style.right = `${marginPx}px`;
      } else {
        node.style.bottom = `${marginPx}px`;
        node.style.left = `${marginPx}px`;
      }

      node.innerHTML = generateMarkerSVG(ids[i], { lightColor, darkColor });
    }
    this.currentMset = mset;
  }
}
