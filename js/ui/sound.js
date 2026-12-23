/**
 * Lightweight Web Audio synthesizer for crisp, unobtrusive UI cues (zero audio assets needed).
 */

class SoundFX {
  constructor() {
    this.enabled = true;
    this.ctx = null;
  }

  _ensureCtx() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  _tone(freq, dur = 0.11, type = 'sine', gainVal = 0.08, delay = 0) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(gainVal, t0 + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  playStep() {
    this._tone(523.25, 0.1, 'triangle', 0.07, 0);
    this._tone(659.25, 0.14, 'triangle', 0.07, 0.07);
  }

  playReady() {
    this._tone(587.33, 0.09, 'sine', 0.06, 0);
    this._tone(880, 0.12, 'sine', 0.06, 0.06);
  }

  playTick() {
    this._tone(740, 0.05, 'sine', 0.045, 0);
  }

  playReveal() {
    this._tone(523.25, 0.14, 'triangle', 0.08, 0);
    this._tone(659.25, 0.14, 'triangle', 0.08, 0.09);
    this._tone(783.99, 0.16, 'triangle', 0.08, 0.18);
    this._tone(1046.5, 0.28, 'triangle', 0.09, 0.28);
  }
}

export const sfx = new SoundFX();
