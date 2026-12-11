/**
 * Clean Canvas-based MediaRecorder for Camera Mode.
 * - Draws ONLY the raw camera video frame onto an offscreen recording canvas
 *   (HUD indicators and marker debug boxes are NEVER burned into the recording).
 * - Supports optional center crop-zoom (1.0x..1.5x) so corner ArUco markers and
 *   Display bezels can be cropped out of the saved video while full-frame tracking continues.
 * - Auto-selects best codec for iOS Safari (MP4/H.264) and Android Chrome (WebM VP9/VP8).
 */

const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

export function selectSupportedMimeType() {
  if (typeof MediaRecorder === 'undefined') return '';
  if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // ignore unsupported checks
    }
  }
  return '';
}

export class CleanCanvasRecorder {
  constructor(videoEl) {
    this.video = videoEl;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.cropZoom = 1.0;

    this.mediaRecorder = null;
    this.chunks = [];
    this.isRecording = false;
    this.startedAtMs = 0;
    this.mimeType = '';
    this._drawRaf = null;
  }

  get isSupported() {
    return (
      typeof MediaRecorder !== 'undefined' &&
      typeof this.canvas.captureStream === 'function'
    );
  }

  setCropZoom(zoom) {
    this.cropZoom = Math.max(1.0, Math.min(1.6, Number(zoom) || 1.0));
  }

  getElapsedMs() {
    if (!this.isRecording) return 0;
    return Math.max(0, performance.now() - this.startedAtMs);
  }

  start() {
    if (this.isRecording) return false;
    if (!this.isSupported || !this.video.videoWidth || !this.video.videoHeight) {
      return false;
    }

    // Cap output dimension at 1920x1080 for smooth real-time encoding on mobile
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    this.canvas.width = Math.round(vw * scale);
    this.canvas.height = Math.round(vh * scale);

    this.chunks = [];
    this.mimeType = selectSupportedMimeType();

    // Draw initial frame before capturing stream
    this._drawVideoFrame();
    const stream = this.canvas.captureStream(30);

    const options = { videoBitsPerSecond: 6_500_000 };
    if (this.mimeType) {
      options.mimeType = this.mimeType;
    }

    try {
      this.mediaRecorder = new MediaRecorder(stream, options);
    } catch {
      // Retry with default browser codec if custom options rejected
      this.mediaRecorder = new MediaRecorder(stream);
      this.mimeType = this.mediaRecorder.mimeType || 'video/webm';
    }

    this.mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    this.isRecording = true;
    this.startedAtMs = performance.now();
    this.mediaRecorder.start(250);
    this._startDrawLoop();
    return true;
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.isRecording || !this.mediaRecorder) {
        resolve(null);
        return;
      }

      const durationMs = this.getElapsedMs();
      const recorder = this.mediaRecorder;
      this.isRecording = false;
      this._stopDrawLoop();

      recorder.onstop = () => {
        const finalMime = this.mimeType || recorder.mimeType || 'video/webm';
        const ext = finalMime.includes('mp4') ? 'mp4' : 'webm';
        const blob = new Blob(this.chunks, { type: finalMime });
        const url = URL.createObjectURL(blob);
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const filename = `spatial-3d-${ts}.${ext}`;

        // Stop synthetic capture stream tracks cleanly
        try {
          recorder.stream.getTracks().forEach((t) => t.stop());
        } catch {
          // ignore
        }

        this.mediaRecorder = null;
        this.chunks = [];
        resolve({
          blob,
          url,
          filename,
          mimeType: finalMime,
          ext,
          durationMs,
          sizeBytes: blob.size,
        });
      };

      try {
        recorder.stop();
      } catch {
        resolve(null);
      }
    });
  }

  _startDrawLoop() {
    let lastDrawMs = 0;
    const loop = (now) => {
      if (!this.isRecording) return;
      if (now - lastDrawMs >= 32) {
        lastDrawMs = now;
        this._drawVideoFrame();
      }
      this._drawRaf = requestAnimationFrame(loop);
    };
    this._drawRaf = requestAnimationFrame(loop);
  }

  _stopDrawLoop() {
    if (this._drawRaf !== null) {
      cancelAnimationFrame(this._drawRaf);
      this._drawRaf = null;
    }
  }

  _drawVideoFrame() {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh) return;

    const zoom = this.cropZoom;
    const sw = vw / zoom;
    const sh = vh / zoom;
    const sx = (vw - sw) * 0.5;
    const sy = (vh - sh) * 0.5;

    this.ctx.drawImage(
      this.video,
      sx,
      sy,
      sw,
      sh,
      0,
      0,
      this.canvas.width,
      this.canvas.height
    );
  }

  destroy() {
    this._stopDrawLoop();
    if (this.isRecording && this.mediaRecorder) {
      try {
        this.mediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    this.isRecording = false;
  }
}
