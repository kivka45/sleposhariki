/**
 * Step-by-step Timelapse Player for «Слепошарики».
 * Replays any recorded ops[] list progressively with speed control (1x/2x/4x),
 * play/pause, scrubbing, and synchronized step instruction captions.
 */

import { CANVAS_W, CANVAS_H, renderOp } from './engine.js?v=5';

export class TimelapsePlayer {
  constructor({ canvas, onUpdate = () => {} }) {
    this.canvas = canvas;
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.ctx = canvas.getContext('2d');
    this.scratch = document.createElement('canvas');
    this.scratch.width = CANVAS_W;
    this.scratch.height = CANVAS_H;

    this.onUpdate = onUpdate;
    this.ops = [];
    this.steps = [];
    this.playersById = {};

    this.playing = false;
    this.speed = 2; // 1 | 2 | 4
    this.currentOpIdx = 0;
    this.subPointCount = 0;
    this.rafId = null;
    this.lastFrameTime = 0;
  }

  load({ ops = [], steps = [], playersById = {} }) {
    this.pause();
    this.ops = Array.isArray(ops) ? ops : [];
    this.steps = Array.isArray(steps) ? steps : [];
    this.playersById = playersById || {};
    this.currentOpIdx = 0;
    this.subPointCount = 0;
    this._clear();
    this._emitState();
  }

  _clear() {
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  }

  setSpeed(speed) {
    this.speed = Number(speed) || 2;
    this._emitState();
  }

  seekToOp(index) {
    this.pause();
    const clamped = Math.max(0, Math.min(this.ops.length, Math.round(index)));
    this.currentOpIdx = clamped;
    this.subPointCount = 0;
    this._clear();
    for (let i = 0; i < clamped; i++) {
      renderOp(this.ctx, this.ops[i], this.scratch);
    }
    this._emitState();
  }

  seekToStep(stepIndex) {
    // Render everything up to the end of stepIndex
    let lastIdx = 0;
    for (let i = 0; i < this.ops.length; i++) {
      if ((this.ops[i].stepIndex ?? 0) <= stepIndex) {
        lastIdx = i + 1;
      }
    }
    this.seekToOp(lastIdx);
  }

  play() {
    if (this.ops.length === 0) return;
    if (this.currentOpIdx >= this.ops.length) {
      this.currentOpIdx = 0;
      this.subPointCount = 0;
      this._clear();
    }
    this.playing = true;
    this.lastFrameTime = performance.now();
    this._emitState();
    this._loop();
  }

  pause() {
    this.playing = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._emitState();
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  _loop() {
    if (!this.playing) return;
    this.rafId = requestAnimationFrame((now) => {
      const dt = Math.min(80, now - this.lastFrameTime);
      this.lastFrameTime = now;
      this._advance(dt);
      if (this.playing) this._loop();
    });
  }

  _advance(dtMs) {
    if (this.currentOpIdx >= this.ops.length) {
      this.pause();
      return;
    }

    // Points / ops budget per frame scaled by speed
    const op = this.ops[this.currentOpIdx];
    const hasManyPts = op.pts && op.pts.length > 10;

    if (!hasManyPts) {
      // Instant op (shape, fill, short dot) — pace nicely
      this.subPointCount += dtMs * 0.012 * this.speed;
      if (this.subPointCount >= 1) {
        renderOp(this.ctx, op, this.scratch);
        this.currentOpIdx++;
        this.subPointCount = 0;
        this._emitState();
      }
      return;
    }

    // Smooth progressive stroke playback
    const totalPairs = op.pts.length / 2;
    const prevPairs = Math.floor(this.subPointCount);
    const pairsPerMs = Math.max(0.055, (totalPairs / 420)) * this.speed;
    this.subPointCount = Math.min(totalPairs, this.subPointCount + Math.max(1.5, dtMs * pairsPerMs));
    const nextPairs = Math.floor(this.subPointCount);

    if (nextPairs >= totalPairs) {
      // Finalize clean full op over base
      this._renderCompletedUpTo(this.currentOpIdx + 1);
      this.currentOpIdx++;
      this.subPointCount = 0;
      this._emitState();
    } else if (nextPairs > prevPairs) {
      // Render partial stroke cleanly
      this._renderCompletedUpTo(this.currentOpIdx);
      const partial = { ...op, pts: op.pts.slice(0, nextPairs * 2) };
      renderOp(this.ctx, partial, this.scratch);
      this._emitState();
    }
  }

  _renderCompletedUpTo(count) {
    // Fast replay cache: for normal drawing sizes (<300 ops) replaying or caching base is instant,
    // and we cache the base imageData per op index for 60fps silky smoothness even on phones!
    if (this._cachedBaseIdx !== count) {
      this._clear();
      for (let i = 0; i < count; i++) {
        renderOp(this.ctx, this.ops[i], this.scratch);
      }
      this._cachedBaseIdx = count;
      this._cachedImage = this.ctx.getImageData(0, 0, CANVAS_W, CANVAS_H);
    } else if (this._cachedImage) {
      this.ctx.putImageData(this._cachedImage, 0, 0);
    }
  }

  _emitState() {
    const activeOp = this.ops[Math.min(this.currentOpIdx, Math.max(0, this.ops.length - 1))];
    const stepIndex = activeOp ? (activeOp.stepIndex ?? 0) : 0;
    const step = this.steps[stepIndex] || null;
    const author = activeOp?.playerId ? this.playersById[activeOp.playerId] : null;
    this.onUpdate({
      playing: this.playing,
      speed: this.speed,
      currentOp: this.currentOpIdx,
      totalOps: this.ops.length,
      stepIndex,
      totalSteps: this.steps.length,
      stepText: step?.text || '',
      authorName: author?.name || '',
      authorColor: author?.color || '',
    });
  }

  destroy() {
    this.pause();
    this._cachedImage = null;
  }
}
