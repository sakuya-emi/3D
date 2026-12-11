/**
 * Screen Wake Lock API helper for keeping the Display smartphone awake during filming.
 * Automatically re-acquires the lock if the tab returns to foreground.
 */

export class WakeLockManager {
  constructor(onStateChange = () => {}) {
    this.sentinel = null;
    this.enabled = false;
    this.onStateChange = onStateChange;
    this._handleVisibility = this._handleVisibility.bind(this);
  }

  get isSupported() {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  get isActive() {
    return Boolean(this.sentinel && !this.sentinel.released);
  }

  async enable() {
    this.enabled = true;
    document.addEventListener('visibilitychange', this._handleVisibility);
    return this._acquire();
  }

  async disable() {
    this.enabled = false;
    document.removeEventListener('visibilitychange', this._handleVisibility);
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // Ignore release errors
      }
      this.sentinel = null;
    }
    this.onStateChange(false);
  }

  async _acquire() {
    if (!this.isSupported || !this.enabled) {
      this.onStateChange(false);
      return false;
    }
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.onStateChange(false);
      });
      this.onStateChange(true);
      return true;
    } catch {
      this.onStateChange(false);
      return false;
    }
  }

  async _handleVisibility() {
    if (document.visibilityState === 'visible' && this.enabled && !this.isActive) {
      await this._acquire();
    }
  }
}
