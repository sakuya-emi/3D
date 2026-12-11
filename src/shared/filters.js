/**
 * 1€ Filter (One Euro Filter) for jitter-free, low-latency 3D pose smoothing
 * plus smooth re-acquisition blending when returning from fallback to marker lock.
 * Reference: Géry Casiez, Nicolas Roussel, Daniel Vogel (CHI 2012).
 */

class LowPassFilter {
  constructor() {
    this.initialized = false;
    this.hatX = 0;
  }

  reset(value = 0) {
    this.initialized = true;
    this.hatX = value;
  }

  filter(x, alpha) {
    if (!this.initialized) {
      this.initialized = true;
      this.hatX = x;
      return x;
    }
    this.hatX = alpha * x + (1 - alpha) * this.hatX;
    return this.hatX;
  }
}

export class OneEuroFilter {
  constructor({ minCutoff = 1.2, beta = 0.004, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xFilter = new LowPassFilter();
    this.dxFilter = new LowPassFilter();
    this.lastTime = null;
    this.lastRaw = 0;
  }

  _alpha(cutoff, dt) {
    const tau = 1.0 / (2.0 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / dt);
  }

  reset(value, timestampMs = performance.now()) {
    this.xFilter.reset(value);
    this.dxFilter.reset(0);
    this.lastTime = timestampMs;
    this.lastRaw = value;
  }

  filter(value, timestampMs = performance.now()) {
    if (this.lastTime === null) {
      this.reset(value, timestampMs);
      return value;
    }
    const dt = Math.max(0.001, Math.min(0.25, (timestampMs - this.lastTime) / 1000));
    this.lastTime = timestampMs;

    const dx = (value - this.lastRaw) / dt;
    this.lastRaw = value;

    const edValue = this.dxFilter.filter(dx, this._alpha(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(edValue);
    return this.xFilter.filter(value, this._alpha(cutoff, dt));
  }
}

export class PoseSmoother {
  constructor({ minCutoff = 1.05, beta = 0.0085, dCutoff = 1.2 } = {}) {
    this.fx = new OneEuroFilter({ minCutoff, beta, dCutoff });
    this.fy = new OneEuroFilter({ minCutoff, beta, dCutoff });
    this.fz = new OneEuroFilter({ minCutoff: minCutoff * 0.55, beta: beta * 0.5, dCutoff });
    this.blendStartMs = 0;
    this.blendDurationMs = 280;
    this.blendFrom = null;
    this.current = null;
  }

  reset(pos, timestampMs = performance.now()) {
    this.fx.reset(pos.x, timestampMs);
    this.fy.reset(pos.y, timestampMs);
    this.fz.reset(pos.z, timestampMs);
    this.blendFrom = null;
    this.current = { x: pos.x, y: pos.y, z: pos.z };
    return this.current;
  }

  /**
   * Call when re-acquiring absolute marker lock after a fallback period
   * so the transition into the true position is smooth and non-jarring.
   */
  beginReacquireBlend(fromPos, timestampMs = performance.now(), durationMs = 280) {
    this.blendFrom = { x: fromPos.x, y: fromPos.y, z: fromPos.z };
    this.blendStartMs = timestampMs;
    this.blendDurationMs = durationMs;
  }

  update(rawPos, timestampMs = performance.now()) {
    const sx = this.fx.filter(rawPos.x, timestampMs);
    const sy = this.fy.filter(rawPos.y, timestampMs);
    const sz = this.fz.filter(rawPos.z, timestampMs);

    let outX = sx;
    let outY = sy;
    let outZ = sz;

    if (this.blendFrom) {
      const elapsed = timestampMs - this.blendStartMs;
      const t = Math.max(0, Math.min(1, elapsed / this.blendDurationMs));
      // Smoothstep easing
      const ease = t * t * (3 - 2 * t);
      outX = this.blendFrom.x + (sx - this.blendFrom.x) * ease;
      outY = this.blendFrom.y + (sy - this.blendFrom.y) * ease;
      outZ = this.blendFrom.z + (sz - this.blendFrom.z) * ease;
      if (t >= 1) {
        this.blendFrom = null;
      }
    }

    this.current = { x: outX, y: outY, z: outZ };
    return this.current;
  }
}
