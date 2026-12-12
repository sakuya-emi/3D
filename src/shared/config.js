/**
 * Physical screen presets, ArUco marker set configuration, and shared constants.
 * All physical dimensions are stored in millimeters (mm).
 * Preset dimensions represent active screen area (shortSideMm x longSideMm).
 */

export const SCREEN_PRESETS = [
  {
    id: 'iphone-std',
    label: 'iPhone 標準 (6.1")',
    shortMm: 64.5,
    longMm: 139.5,
    note: 'iPhone 14 / 15 / 16 / Pro',
  },
  {
    id: 'iphone-promax',
    label: 'iPhone Pro Max (6.7–6.9")',
    shortMm: 71.0,
    longMm: 154.0,
    note: 'iPhone 15/16 Pro Max / Plus',
  },
  {
    id: 'android-std',
    label: 'Android 標準 (6.3–6.5")',
    shortMm: 67.5,
    longMm: 148.0,
    note: 'Pixel / Galaxy S / Xperia',
  },
  {
    id: 'android-ultra',
    label: 'Android 大画面 (6.8")',
    shortMm: 73.0,
    longMm: 158.0,
    note: 'Galaxy Ultra / Pixel Pro XL',
  },
  {
    id: 'tablet-mini',
    label: 'iPad mini (8.3")',
    shortMm: 118.0,
    longMm: 180.0,
    note: 'コンパクトタブレット',
  },
  {
    id: 'tablet-std',
    label: 'iPad / タブレット (11")',
    shortMm: 162.0,
    longMm: 232.0,
    note: 'iPad Air / Pro 11"',
  },
  {
    id: 'laptop-14',
    label: 'ノートPC (14" テスト用)',
    shortMm: 194.0,
    longMm: 302.0,
    note: 'PCブラウザでの動作確認向け',
  },
  {
    id: 'custom',
    label: 'カスタム (mm入力)',
    shortMm: 65.0,
    longMm: 140.0,
    note: '実測値を直接入力',
  },
];

// ARUCO_MIP_16h3 has 250 unique 4x4 codes -> 60 disjoint sets of 4 markers (IDs 0..239)
export const MAX_MARKER_SETS = 60;
export const ARUCO_DICTIONARY = 'ARUCO_MIP_16h3';

export const DEFAULT_DISPLAY_SETTINGS = {
  presetId: 'iphone-std',
  customShortMm: 65.0,
  customLongMm: 140.0,
  markerSizeMm: 14.5,      // Outer SVG size including white quiet zone (black square = 0.75 * markerSizeMm)
  markerMarginMm: 2.5,     // Inset from viewport edges
  markerContrast: 0.95,    // 0.35..1.0 opacity/contrast for subtle vs high-reliability tracking
  markersVisible: true,
  scenePreset: 'diorama',  // 'diorama' | 'gyro' | 'terrarium' | 'custom'
  parallaxGain: 1.0,       // 0.6..1.6 (1.0 = exact physical Kooima projection)
  zScale: 1.0,             // 0.6..2.0 virtual distance scale (>1 reduces close-up fisheye stretch)
  minZMm: 130,             // 70..300 minimum virtual eye distance (mm) to prevent extreme close-up warp
};

export const CAMERA_LENS_PRESETS = [
  { id: 'std', label: '標準 1×', focalScale: 0.78, k1: 0.06 },
  { id: 'wide', label: '広角・近距離', focalScale: 0.68, k1: 0.16 },
  { id: 'macro', label: '超広角 0.5×', focalScale: 0.52, k1: 0.30 },
  { id: 'tele', label: '望遠 2×', focalScale: 1.38, k1: 0.00 },
];

export const DEFAULT_CAMERA_POSE = {
  x: 0,
  y: 0,
  z: 420, // mm
};

/**
 * Compute active viewport physical width & height in mm, respecting current screen orientation
 * and browser chrome (viewport aspect ratio vs physical screen aspect ratio).
 */
export function computeViewportMm(shortMm, longMm, viewportW, viewportH) {
  const safeShort = Math.max(30, Math.min(800, Number(shortMm) || 65));
  const safeLong = Math.max(30, Math.min(1200, Number(longMm) || 140));
  const s = Math.min(safeShort, safeLong);
  const l = Math.max(safeShort, safeLong);

  const vw = Math.max(1, viewportW || window.innerWidth || 390);
  const vh = Math.max(1, viewportH || window.innerHeight || 844);
  const isLandscape = vw >= vh;

  if (isLandscape) {
    // Browser address bar typically reduces vertical height slightly; anchor on the longer side
    // unless viewport is narrower than expected.
    const widthMm = l;
    const heightMm = Math.min(s, widthMm * (vh / vw));
    return {
      widthMm: round1(widthMm),
      heightMm: round1(heightMm),
    };
  } else {
    // Portrait: width matches physical short side; height scales by actual viewport aspect ratio
    // so browser UI chrome is automatically accounted for.
    const widthMm = s;
    const heightMm = Math.min(l, widthMm * (vh / vw));
    return {
      widthMm: round1(widthMm),
      heightMm: round1(heightMm),
    };
  }
}

/**
 * Generate a short unambiguous room ID (lowercase alphanumeric, excluding confusing chars).
 */
export function generateRoomId(length = 6) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(length);
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let id = '';
  for (let i = 0; i < length; i++) {
    id += alphabet[bytes[i] % alphabet.length];
  }
  return id;
}

/**
 * Generate a random session-specific ArUco marker set index (0..MAX_MARKER_SETS-1).
 */
export function generateMarkerSetId() {
  return Math.floor(Math.random() * MAX_MARKER_SETS);
}

/**
 * Return the 4 unique ArUco marker IDs for a given marker set: [TL, TR, BR, BL].
 */
export function getMarkerIdsForSet(mset) {
  const idx = ((Number(mset) || 0) % MAX_MARKER_SETS + MAX_MARKER_SETS) % MAX_MARKER_SETS;
  const base = idx * 4;
  return [base, base + 1, base + 2, base + 3];
}

export function round1(v) {
  return Math.round(v * 10) / 10;
}

export function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}
