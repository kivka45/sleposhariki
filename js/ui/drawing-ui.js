/**
 * Pro Drawing Studio UI Controller for «Слепошарики».
 * Handles brushes, size/opacity preview, artist palette + step colors, custom color picker,
 * keyboard shortcuts, grid toggle, TTS, timer display, reactions, and cooperative modes.
 */

import { ARTIST_PALETTE_COLOR, ARTIST_PALETTE_BW } from '../state.js?v=5';
import { CANVAS_W } from '../canvas/engine.js?v=5';
import { drawGridOverlay } from '../canvas/grid-overlay.js?v=5';
import { tts } from './tts.js?v=5';
import { sfx } from './sound.js?v=5';
import { escapeHtml } from './lobby.js?v=5';

const $ = (id) => document.getElementById(id);

const TOOL_NAMES = {
  pen: 'Ручка',
  marker: 'Маркер',
  soft: 'Мягкая кисть',
  pencil: 'Графит',
  fill: 'Заливка',
  line: 'Линия',
  oval: 'Овал / круг',
  rect: 'Прямоугольник',
  eyedropper: 'Пипетка',
  eraser: 'Ластик',
};

export class DrawingUI {
  constructor({ state, engine, actions }) {
    this.state = state;
    this.engine = engine;
    this.actions = actions;
    this.recentColors = ['#4f63ff', '#e63946', '#22c55e', '#f59e0b'];
    this.localGridOverride = null;
    this.historyOpen = false;
    this.timerInterval = null;
    this.lastSpokenKey = '';
    this.markerAlpha = 0.55;
    this.normalAlpha = 1;

    // Zoom, Pan, Focus, and Pro Brush Cursor state
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.focusMode = false;
    this.spaceHeld = false;
    this.altHeld = false;
    this.isPanning = false;
    this.panPointerId = null;
    this.panStart = null;
    this.touchPoints = new Map();
    this.pinchStart = null;
    this.pointerInsideStage = false;
    this.lastPointerX = -999;
    this.lastPointerY = -999;

    this._bindEvents();
    this._bindViewportAndCursor();
    this._bindShortcuts();
  }

  _bindEvents() {
    // Tool rail selection
    $('tools-rail')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.tool-btn');
      if (!btn || btn.disabled) return;
      this.selectTool(btn.dataset.tool);
    });

    // Brush size slider & presets (blur non-text controls so Alt/Space/Ctrl+Z shortcuts NEVER stop working!)
    $('slider-brush-size')?.addEventListener('input', (e) => {
      this.setBrushSize(Number(e.target.value));
    });
    $('slider-brush-size')?.addEventListener('change', (e) => e.target.blur());
    $('slider-brush-size')?.addEventListener('pointerup', (e) => e.target.blur());
    $('size-presets')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.size-preset-btn');
      if (!btn) return;
      this.setBrushSize(Number(btn.dataset.size));
      btn.blur();
    });

    // Opacity slider
    $('slider-brush-alpha')?.addEventListener('input', (e) => {
      const pct = Number(e.target.value);
      const val = pct / 100;
      this.engine.setAlpha(val);
      if (this.engine.tool === 'marker') this.markerAlpha = val;
      else this.normalAlpha = val;
      $('brush-alpha-val').textContent = `${pct}%`;
      this._updateBrushPreview();
      this._syncCursorAppearance();
    });
    $('slider-brush-alpha')?.addEventListener('change', (e) => e.target.blur());
    $('slider-brush-alpha')?.addEventListener('pointerup', (e) => e.target.blur());

    // Optional Line Stabilization («Плавная кисть», OFF by default!)
    $('toggle-brush-smooth')?.addEventListener('change', (e) => {
      this.engine.setSmoothing(e.target.checked ? 0.62 : 0);
      e.target.blur();
    });

    // Zoom & Focus HUD buttons
    $('btn-zoom-in')?.addEventListener('click', () => this.zoomByCenter(this.zoom * 1.2));
    $('btn-zoom-out')?.addEventListener('click', () => this.zoomByCenter(this.zoom / 1.2));
    $('btn-zoom-reset')?.addEventListener('click', () => this.resetViewport());
    $('btn-canvas-focus')?.addEventListener('click', () => this.toggleFocusMode());

    // Shape fill toggle
    $('shape-fill-toggle')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const filled = btn.dataset.filled === 'true';
      this.engine.setShapeFilled(filled);
      $('shape-fill-toggle').querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
    });

    // Custom color picker
    $('input-custom-color')?.addEventListener('input', (e) => {
      this.selectColor(e.target.value, true);
    });

    // Studio grid quick toggle
    $('studio-grid-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      this.localGridOverride = btn.dataset.grid;
      this._renderGrid();
    });

    // Undo / Redo / Clear
    $('btn-undo')?.addEventListener('click', () => this.engine.undo());
    $('btn-redo')?.addEventListener('click', () => this.engine.redo());
    $('btn-clear-canvas')?.addEventListener('click', () => {
      if (this.state.settings.hardcore) {
        this.actions.toast('В хардкор-режиме очищать холст нельзя! 🔥', true);
        return;
      }
      if (confirm('Очистить весь холст?')) {
        this.actions.clearCanvas();
      }
    });

    // Ready button
    $('btn-step-ready')?.addEventListener('click', () => {
      this.actions.toggleStepReady();
    });

    // Host skip step button
    $('btn-host-force-next')?.addEventListener('click', () => {
      this.actions.hostForceNextStep();
    });

    // Live Leader Mode Dock Controls
    $('leader-canvas-mode-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      this.actions.setLeaderCanvasMode?.(btn.dataset.lmode);
    });
    $('btn-leader-peek')?.addEventListener('click', () => this.actions.openLeaderPeek?.());
    $('btn-leader-toggle-hint')?.addEventListener('click', () => this.actions.toggleLeaderHintVis?.());
    $('btn-leader-flash-hint')?.addEventListener('click', () => this.actions.flashLeaderHint?.());
    $('btn-leader-clear-hint')?.addEventListener('click', () => this.actions.clearLeaderHint?.());
    $('btn-leader-finish')?.addEventListener('click', () => this.actions.leaderFinishRound?.());

    const sendLeaderStep = () => {
      const inp = $('input-leader-step');
      const txt = inp?.value?.trim();
      if (!txt) return;
      this.actions.leaderSendStepText?.(txt);
      inp.value = '';
    };
    $('btn-leader-send-step')?.addEventListener('click', sendLeaderStep);
    $('input-leader-step')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') sendLeaderStep();
    });

    $('leader-ref-thumb')?.addEventListener('click', () => this.actions.openLeaderRefModal?.());
    $('btn-leader-live-upload')?.addEventListener('click', () => $('input-leader-live-file')?.click());
    $('input-leader-live-file')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) {
        this.actions.leaderPickLocalFile?.(file);
        e.target.value = '';
      }
    });
    $('btn-leader-live-random')?.addEventListener('click', () => this.actions.leaderPickRandomBuiltin?.());

    // TTS & Step history
    $('btn-speak-step')?.addEventListener('click', () => {
      this.actions.playCurrentStepAudio?.(true);
    });
    $('btn-studio-tts-settings')?.addEventListener('click', () => {
      this.actions.openTtsModal?.();
    });

    $('btn-toggle-history')?.addEventListener('click', () => {
      this.historyOpen = !this.historyOpen;
      $('draw-step-history')?.classList.toggle('hidden', !this.historyOpen);
    });

    // Reactions
    $('draw-reaction-bar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.reaction-btn');
      if (!btn) return;
      this.actions.sendReaction(btn.dataset.emoji);
    });
  }

  // ---- Zoom, Pan, Pinch-to-Zoom (Safari-safe) & Custom Pro Brush Cursor ----

  _bindViewportAndCursor() {
    const stage = $('canvas-stage');
    const zoomHud = $('canvas-zoom-hud');
    if (!stage) return;

    // Prevent HUD taps/clicks from leaking to canvas drawing or showing brush ring
    zoomHud?.addEventListener('pointerdown', (e) => e.stopPropagation());
    zoomHud?.addEventListener('pointerenter', () => this._hideLocalCursor());

    // Suppress context menu on canvas so RMB-drag pan works smoothly
    stage.addEventListener('contextmenu', (e) => e.preventDefault());

    // Safari iOS native page-pinch protection (Idea #6): keep zoom strictly on canvas!
    ['gesturestart', 'gesturechange', 'gestureend'].forEach((evName) => {
      stage.addEventListener(evName, (e) => e.preventDefault(), { passive: false });
    });
    stage.addEventListener('touchmove', (e) => {
      if (e.touches.length >= 2) e.preventDefault();
    }, { passive: false });

    // Desktop mouse wheel zoom anchored directly under the cursor (smooth & deltaY-proportional!)
    stage.addEventListener('wheel', (e) => {
      if (this.state.view !== 'drawing') return;
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 120;
      dy = Math.max(-120, Math.min(120, dy));
      // ~7.5% per standard 100px notch; smooth wheels & trackpad pinches scale smoothly without jumping!
      const speed = e.ctrlKey ? 0.0045 : 0.00072;
      const factor = Math.exp(-dy * speed);
      this.zoomAt(this.zoom * factor, e.clientX, e.clientY);
    }, { passive: false });

    // Capture-phase pointerdown: handles Space/MMB/RMB desktop pan + 2-finger mobile pinch-to-zoom!
    stage.addEventListener('pointerdown', (e) => {
      if (this.state.view !== 'drawing') return;
      if (e.target.closest('#canvas-zoom-hud')) return;

      if (e.pointerType === 'touch') {
        this._hideLocalCursor();
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.touchPoints.size >= 2) {
          // 2nd finger landed: cleanly cancel any accidental stray 1-finger tap and begin pinch/pan!
          this.engine.cancelActiveStroke();
          this.engine.setPanBlocked(true);
          this._beginPinch(stage);
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      // Desktop mouse pan: Space + LMB, Middle button, or Right button (when zoomed)
      const wantPan = this.spaceHeld || e.button === 1 || (e.button === 2 && this.zoom > 1);
      if (wantPan) {
        e.preventDefault();
        e.stopPropagation();
        this.isPanning = true;
        this.panPointerId = e.pointerId;
        this.panStart = { x: e.clientX, y: e.clientY, panX: this.panX, panY: this.panY };
        this.engine.setPanBlocked(true);
        stage.classList.add('is-panning');
        this._hideLocalCursor();
      }
    }, true);

    // Move handler for desktop pan, 2-finger pinch/pan, and 0ms GPU custom cursor
    window.addEventListener('pointermove', (e) => {
      if (this.state.view !== 'drawing') return;

      // Mobile 2-finger pinch-zoom + pan
      if (e.pointerType === 'touch' && this.touchPoints.has(e.pointerId)) {
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.touchPoints.size >= 2 && this.pinchStart) {
          const pts = [...this.touchPoints.values()];
          const rect = stage.getBoundingClientRect();
          const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
          const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
          const midY = (pts[0].y + pts[1].y) / 2 - rect.top;

          const nextZoom = Math.max(1, Math.min(5, this.pinchStart.zoom * (dist / this.pinchStart.dist)));
          const ratio = nextZoom / this.pinchStart.zoom;
          this.panX = midX - (this.pinchStart.midX - this.pinchStart.panX) * ratio;
          this.panY = midY - (this.pinchStart.midY - this.pinchStart.panY) * ratio;
          this.zoom = nextZoom;
          this.applyViewportTransform();
        }
        return;
      }

      // Desktop mouse pan
      if (this.isPanning && e.pointerId === this.panPointerId && this.panStart) {
        this.panX = this.panStart.panX + (e.clientX - this.panStart.x);
        this.panY = this.panStart.panY + (e.clientY - this.panStart.y);
        this.applyViewportTransform();
        return;
      }

      // Update live custom GPU brush cursor on desktop mouse/pen (also tracks live e.altKey!)
      if (e.pointerType !== 'touch') {
        const rect = stage.getBoundingClientRect();
        const lx = e.clientX - rect.left;
        const ly = e.clientY - rect.top;
        const overHud = Boolean(e.target?.closest?.('#canvas-zoom-hud'));
        const inside = !overHud && rect.width > 0 && lx >= 0 && ly >= 0 && lx <= rect.width && ly <= rect.height;
        const wasHidden = $('local-brush-cursor')?.classList.contains('hidden');
        this.pointerInsideStage = inside;

        const nextAlt = Boolean(e.altKey);
        if (nextAlt !== this.altHeld) {
          this.altHeld = nextAlt;
          this._syncCursorAppearance();
        }

        if (!inside) {
          this._hideLocalCursor();
        } else {
          this.lastPointerX = lx;
          this.lastPointerY = ly;
          if (wasHidden) this._syncCursorAppearance();
          this._positionLocalCursor(lx, ly);
        }
      }
    });

    const endTouchOrPan = (e) => {
      if (e.pointerType === 'touch' && this.touchPoints.has(e.pointerId)) {
        this.touchPoints.delete(e.pointerId);
        if (this.touchPoints.size < 2) this.pinchStart = null;
        if (this.touchPoints.size === 0 && !this.spaceHeld && !this.isPanning) {
          this.engine.setPanBlocked(false);
        }
      }
      if (this.isPanning && e.pointerId === this.panPointerId) {
        this.isPanning = false;
        this.panPointerId = null;
        this.panStart = null;
        stage.classList.remove('is-panning');
        if (!this.spaceHeld && this.touchPoints.size < 2) {
          this.engine.setPanBlocked(false);
        }
        if (this.pointerInsideStage && !this.spaceHeld) {
          this._positionLocalCursor(this.lastPointerX, this.lastPointerY);
        }
      }
    };
    window.addEventListener('pointerup', endTouchOrPan);
    window.addEventListener('pointercancel', endTouchOrPan);

    stage.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      this.pointerInsideStage = true;
      const rect = stage.getBoundingClientRect();
      this.lastPointerX = e.clientX - rect.left;
      this.lastPointerY = e.clientY - rect.top;
      this._syncCursorAppearance();
      this._positionLocalCursor(this.lastPointerX, this.lastPointerY);
    });
    stage.addEventListener('pointerleave', () => {
      this.pointerInsideStage = false;
      this._hideLocalCursor();
    });

    // Re-clamp pan & refresh cursor proportions cleanly on window resize
    window.addEventListener('resize', () => {
      if (this.state.view === 'drawing') {
        this.applyViewportTransform();
      }
    });

    window.addEventListener('blur', () => {
      this.spaceHeld = false;
      this.altHeld = false;
      this.isPanning = false;
      this.touchPoints.clear();
      this.pinchStart = null;
      this.engine.setPanBlocked(false);
      stage.classList.remove('is-pan-ready', 'is-panning');
      this._hideLocalCursor();
    });
  }

  _beginPinch(stage) {
    const pts = [...this.touchPoints.values()];
    if (pts.length < 2) return;
    const rect = stage.getBoundingClientRect();
    this.pinchStart = {
      dist: Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
      midX: (pts[0].x + pts[1].x) / 2 - rect.left,
      midY: (pts[0].y + pts[1].y) / 2 - rect.top,
      zoom: this.zoom,
      panX: this.panX,
      panY: this.panY,
    };
  }

  zoomAt(nextZoom, clientX, clientY) {
    const stage = $('canvas-stage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const clamped = Math.max(1, Math.min(5, nextZoom));
    const ratio = clamped / this.zoom;
    this.panX = sx - (sx - this.panX) * ratio;
    this.panY = sy - (sy - this.panY) * ratio;
    this.zoom = clamped;
    this.applyViewportTransform();
  }

  zoomByCenter(nextZoom) {
    const stage = $('canvas-stage');
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    this.zoomAt(nextZoom, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  resetViewport(immediate = false) {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.applyViewportTransform({ immediate });
  }

  applyViewportTransform({ immediate = false } = {}) {
    const stage = $('canvas-stage');
    const vp = $('canvas-viewport');
    if (!stage || !vp) return;

    if (this.zoom <= 1.005) {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
    } else {
      const w = stage.clientWidth || 1;
      const h = stage.clientHeight || 1;
      const minX = w * (1 - this.zoom);
      const minY = h * (1 - this.zoom);
      this.panX = Math.max(minX, Math.min(0, this.panX));
      this.panY = Math.max(minY, Math.min(0, this.panY));
    }

    // Overlay viewport (hints, grid, GPU remote cursors) moves smoothly with zoom/pan
    vp.style.transform = `translate3d(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px, 0) scale(${this.zoom.toFixed(4)})`;
    stage.style.setProperty('--canvas-zoom', this.zoom.toFixed(4));
    stage.style.setProperty('--inv-zoom', (1 / this.zoom).toFixed(4));

    // Vector canvas engine uses 120fps CSS delta during gestures + crisp vector re-render on settle!
    this.engine.updateViewport(this.zoom, this.panX, this.panY, { immediate });

    const pctBtn = $('btn-zoom-reset');
    if (pctBtn) pctBtn.textContent = `${Math.round(this.zoom * 100)}%`;
    const outBtn = $('btn-zoom-out');
    if (outBtn) outBtn.disabled = this.zoom <= 1.01;
    const inBtn = $('btn-zoom-in');
    if (inBtn) inBtn.disabled = this.zoom >= 4.99;

    this._syncCursorAppearance();
    this.actions.onViewportResized?.();
  }

  toggleFocusMode(forceVal = null) {
    const next = forceVal === null ? !this.focusMode : !!forceVal;
    if (next === this.focusMode) return;
    this.focusMode = next;
    $('view-drawing')?.classList.toggle('studio-focus-mode', next);
    document.body.classList.toggle('focus-canvas-active', next);
    const btn = $('btn-canvas-focus');
    if (btn) {
      btn.classList.toggle('active', next);
      btn.textContent = next ? '✕' : '⛶';
      btn.title = next ? 'Выйти из режима фокуса (Esc / F)' : 'Фокус на холст / На весь экран (F)';
      btn.blur();
    }
    requestAnimationFrame(() => this.applyViewportTransform({ immediate: true }));
  }

  _positionLocalCursor(lx, ly) {
    const el = $('local-brush-cursor');
    if (!el) return;
    if (!this.engine.enabled || this.spaceHeld || this.isPanning || !this.pointerInsideStage) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    el.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0)`;
  }

  _hideLocalCursor() {
    $('local-brush-cursor')?.classList.add('hidden');
  }

  _syncCursorAppearance() {
    const el = $('local-brush-cursor');
    const live = $('live-canvas');
    if (!el || !live) return;

    const tool = this.altHeld ? 'eyedropper' : this.engine.tool;
    const color = this.engine.color || '#181c24';

    if (tool === 'eyedropper') {
      el.innerHTML = `
        <div class="lbc-svg-wrap is-tip-bl">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path d="m2 22 1-1h3l9-9M3 21v-3l9-9m3-3 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="m2 22 1-1h3l9-9M3 21v-3l9-9m3-3 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" stroke="#181c24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="19" cy="19" r="3.6" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>
          </svg>
        </div>
      `;
      return;
    }

    if (tool === 'fill') {
      el.innerHTML = `
        <div class="lbc-svg-wrap is-tip-bc">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path d="M12 2.5C12 2.5 6 9.5 6 14a6 6 0 1 0 12 0c0-4.5-6-11.5-6-11.5Z" fill="${color}" stroke="#ffffff" stroke-width="2.2"/>
            <path d="M12 2.5C12 2.5 6 9.5 6 14a6 6 0 1 0 12 0c0-4.5-6-11.5-6-11.5Z" stroke="#181c24" stroke-width="1.2"/>
            <circle cx="12" cy="21.2" r="2.1" fill="#4f63ff" stroke="#ffffff" stroke-width="1.3"/>
          </svg>
        </div>
      `;
      return;
    }

    if (tool === 'line' || tool === 'oval' || tool === 'rect') {
      el.innerHTML = `
        <div class="lbc-svg-wrap is-centered">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path d="M12 2v6M12 16v6M2 12h6M16 12h6" stroke="#ffffff" stroke-width="3.6" stroke-linecap="round"/>
            <path d="M12 2v6M12 16v6M2 12h6M16 12h6" stroke="#4f63ff" stroke-width="1.8" stroke-linecap="round"/>
            <circle cx="12" cy="12" r="2" fill="${color}" stroke="#ffffff" stroke-width="1.2"/>
          </svg>
        </div>
      `;
      return;
    }

    // Brush / Eraser live-sized ring (accurately scaled to current stage width & vector zoom!)
    const stageW = $('canvas-stage')?.clientWidth || CANVAS_W;
    const rawPx = this.engine.size * ((stageW * this.zoom) / CANVAS_W);
    const d = Math.max(10, Math.min(260, Math.round(rawPx)));
    const isEraser = tool === 'eraser';
    const isSoft = tool === 'soft';
    const cls = `lbc-ring${isEraser ? ' is-eraser' : ''}${isSoft ? ' is-soft' : ''}`;
    const dot = isEraser
      ? ''
      : `<span class="lbc-center-dot" style="background:${color}"></span>`;
    el.innerHTML = `<div class="${cls}" style="width:${d}px;height:${d}px">${dot}</div>`;
  }

  _isTextInputFocused() {
    const el = document.activeElement;
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      // NEVER block shortcuts when focus is on range sliders (brush size/opacity), checkboxes, or color pickers!
      return !['range', 'checkbox', 'radio', 'color', 'button', 'submit'].includes(t);
    }
    return false;
  }

  _bindShortcuts() {
    window.addEventListener('keydown', (e) => {
      if (this.state.view !== 'drawing') return;
      if (this._isTextInputFocused()) return;

      // Spacebar -> Hold to Pan canvas (also prevent activating any focused toolbar button!)
      if (e.code === 'Space') {
        e.preventDefault();
        if (!this.spaceHeld) {
          this.spaceHeld = true;
          this.engine.setPanBlocked(true);
          $('canvas-stage')?.classList.add('is-pan-ready');
          this._hideLocalCursor();
        }
        return;
      }

      // Alt -> Instant Eyedropper cursor indicator (works even right after dragging brush size slider!)
      if (e.key === 'Alt' && !this.altHeld) {
        this.altHeld = true;
        this._syncCursorAppearance();
        return;
      }

      // Esc -> Exit Focus mode
      if (e.key === 'Escape' && this.focusMode) {
        this.toggleFocusMode(false);
        return;
      }

      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) this.engine.redo();
        else this.engine.undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault();
        this.engine.redo();
        return;
      }

      // Zoom shortcuts: +, -, 0 (with or without Ctrl/Cmd)
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        this.zoomByCenter(this.zoom * 1.25);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        this.zoomByCenter(this.zoom / 1.25);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        this.resetViewport();
        return;
      }
      if ((key === 'f' || e.code === 'KeyF') && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        this.toggleFocusMode();
        return;
      }

      const map = {
        b: 'pen', m: 'marker', s: 'soft', p: 'pencil',
        g: 'fill', l: 'line', o: 'oval', r: 'rect',
        i: 'eyedropper', e: 'eraser',
      };
      if (map[key]) {
        this.selectTool(map[key]);
      } else if (e.key === '[') {
        this.setBrushSize(Math.max(1, this.engine.size - 3));
      } else if (e.key === ']') {
        this.setBrushSize(Math.min(56, this.engine.size + 3));
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space' && this.spaceHeld) {
        e.preventDefault();
        this.spaceHeld = false;
        $('canvas-stage')?.classList.remove('is-pan-ready');
        if (!this.isPanning && this.touchPoints.size < 2) {
          this.engine.setPanBlocked(false);
        }
        if (this.pointerInsideStage) {
          this._positionLocalCursor(this.lastPointerX, this.lastPointerY);
        }
      }
      if (e.key === 'Alt' && this.altHeld) {
        this.altHeld = false;
        this._syncCursorAppearance();
      }
    });
  }

  onEnterRound() {
    this.localGridOverride = null;
    this.historyOpen = false;
    this.lastSpokenKey = '';
    $('draw-step-history')?.classList.add('hidden');
    this.toggleFocusMode(false);
    this.resetViewport(true);
    requestAnimationFrame(() => this.applyViewportTransform({ immediate: true }));

    // Reset sensible defaults per mode (Smooth brush OFF by default!)
    const isBw = this.state.settings.colorMode === 'bw';
    this.selectTool('pen');
    this.selectColor(isBw ? '#111318' : '#181c24', false);
    this.setBrushSize(7);
    this.engine.setAlpha(1);
    this.engine.setSmoothing(0);
    const sm = $('toggle-brush-smooth');
    if (sm) sm.checked = false;
    $('slider-brush-alpha').value = '100';
    $('brush-alpha-val').textContent = '100%';

    this._renderPalette();
    this._renderGrid();
    this._startTimerLoop();
    this.render();
  }

  onLeaveDrawing() {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.toggleFocusMode(false);
    this.resetViewport();
    this._hideLocalCursor();
    tts.stop();
  }

  selectTool(tool) {
    if (this.state.settings.hardcore && tool === 'eraser') {
      this.actions.toast('Ластик отключён в хардкор-режиме 🔥', true);
      return;
    }
    this.engine.setTool(tool);
    document.querySelectorAll('#tools-rail .tool-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === tool);
    });
    $('insp-tool-label').textContent = TOOL_NAMES[tool] || tool;

    // Show contour/filled toggle for rect & oval
    const isShape = tool === 'rect' || tool === 'oval';
    $('shape-fill-toggle')?.classList.toggle('hidden', !isShape);

    // Keep Marker translucent opacity isolated from crisp drawing/shape tools
    if (tool === 'marker') {
      this.engine.setAlpha(this.markerAlpha);
      const pct = Math.round(this.markerAlpha * 100);
      $('slider-brush-alpha').value = String(pct);
      $('brush-alpha-val').textContent = `${pct}%`;
    } else if (tool !== 'eraser' && tool !== 'eyedropper') {
      this.engine.setAlpha(this.normalAlpha);
      const pct = Math.round(this.normalAlpha * 100);
      $('slider-brush-alpha').value = String(pct);
      $('brush-alpha-val').textContent = `${pct}%`;
    }

    this._updateBrushPreview();
    this._syncCursorAppearance();
  }

  setBrushSize(size) {
    const clamped = Math.max(1, Math.min(56, Math.round(size)));
    this.engine.setSize(clamped);
    $('slider-brush-size').value = String(clamped);
    $('brush-size-val').textContent = `${clamped} px`;
    document.querySelectorAll('#size-presets .size-preset-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.size) === clamped);
    });
    this._updateBrushPreview();
    this._syncCursorAppearance();
  }

  selectColor(hex, recordRecent = true) {
    if (!hex) return;
    this.engine.setColor(hex);
    if (this.engine.tool === 'eraser') this.selectTool('pen');
    if (recordRecent && this.state.settings.colorMode === 'color') {
      this.recentColors = [hex, ...this.recentColors.filter((c) => c.toLowerCase() !== hex.toLowerCase())].slice(0, 5);
    }
    const picker = $('input-custom-color');
    if (picker && /^#[0-9a-f]{6}$/i.test(hex)) picker.value = hex;
    this._renderPalette();
    this._updateBrushPreview();
    this._syncCursorAppearance();
  }

  _updateBrushPreview() {
    const dot = $('brush-preview-dot');
    if (!dot) return;
    const d = Math.max(4, Math.min(44, this.engine.size));
    const isEraser = this.engine.tool === 'eraser';
    const isSoft = this.engine.tool === 'soft';
    dot.style.width = `${d}px`;
    dot.style.height = `${d}px`;
    dot.style.background = isEraser ? '#ffffff' : this.engine.color;
    dot.style.border = isEraser ? '2px dashed #94a3b8' : '1px solid rgba(0,0,0,0.14)';
    dot.style.opacity = isEraser ? '1' : String(this.engine.alpha);
    dot.style.boxShadow = isSoft ? `0 0 ${Math.round(d * 0.55)}px ${this.engine.color}` : 'none';
  }

  _renderPalette() {
    const isBw = this.state.settings.colorMode === 'bw';
    const colors = isBw ? ARTIST_PALETTE_BW : ARTIST_PALETTE_COLOR;
    const grid = $('artist-palette-grid');
    $('insp-palette-mode-badge').textContent = isBw ? 'Ч/Б' : 'Цвет';
    $('custom-color-row')?.classList.toggle('hidden', isBw);

    grid.innerHTML = colors.map((c) => {
      const active = c.toLowerCase() === this.engine.color.toLowerCase();
      return `<button class="swatch ${active ? 'active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`;
    }).join('');

    grid.querySelectorAll('.swatch').forEach((btn) => {
      btn.addEventListener('click', () => this.selectColor(btn.dataset.color, !isBw));
    });

    if (!isBw) {
      const rec = $('recent-colors-strip');
      rec.innerHTML = this.recentColors.map((c) =>
        `<button class="swatch ${c.toLowerCase() === this.engine.color.toLowerCase() ? 'active' : ''}" data-color="${c}" style="background:${c}" title="Недавний ${c}"></button>`
      ).join('');
      rec.querySelectorAll('.swatch').forEach((btn) => {
        btn.addEventListener('click', () => this.selectColor(btn.dataset.color, false));
      });
    }
  }

  _renderGrid() {
    const mode = this.localGridOverride ?? this.state.settings.gridMode;
    drawGridOverlay($('grid-canvas'), mode);
    $('studio-grid-seg')?.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.grid === mode);
    });
  }

  /**
   * Computes the exact step instruction text for THIS player
   * (handles Normal, Shared All, Shared Relay, AND Shared Split Secret Instructions!).
   */
  getMyCurrentInstructionText() {
    const { round, settings, players, me } = this.state;
    const step = round.steps[round.stepIndex];
    if (!step) return '';

    const isSharedSplit = settings.gameMode === 'shared' && settings.sharedSubMode === 'split' && players.length > 1;
    if (isSharedSplit) {
      const myIdx = Math.max(0, players.findIndex((p) => p.id === me.id));
      if (Array.isArray(step.parts) && step.parts.length >= 2) {
        return step.parts[myIdx % step.parts.length];
      }
      // Fallback: interleave consecutive steps cleanly among players
      const offsetStep = round.steps[(round.stepIndex + myIdx) % round.steps.length];
      return offsetStep?.text || step.text;
    }

    return step.text;
  }

  isMyTurnToDraw() {
    const { settings, players, round, me } = this.state;
    if (settings.gameMode !== 'shared') return true;
    if (settings.sharedSubMode !== 'relay') return true;
    if (players.length <= 1) return true;
    const activePlayer = players[round.stepIndex % players.length];
    return activePlayer?.id === me.id;
  }

  updateHistoryButtons(hist) {
    const hardcore = this.state.settings.hardcore;
    const undoBtn = $('btn-undo');
    const redoBtn = $('btn-redo');
    const clearBtn = $('btn-clear-canvas');
    const eraserBtn = $('tool-btn-eraser');

    if (undoBtn) undoBtn.disabled = hardcore || !hist.canUndo;
    if (redoBtn) redoBtn.disabled = hardcore || !hist.canRedo;
    if (clearBtn) clearBtn.disabled = hardcore;
    if (eraserBtn) eraserBtn.disabled = hardcore;
  }

  _startTimerLoop() {
    if (this.timerInterval) clearInterval(this.timerInterval);
    let lastUrgentSec = -1;

    this.timerInterval = setInterval(() => {
      if (this.state.view !== 'drawing') return;
      const timerSec = Number(this.state.settings.timerSec || 0);
      const badge = $('draw-timer');
      if (!badge) return;

      if (timerSec <= 0 || this.state.round.source === 'leader') {
        badge.textContent = '∞';
        badge.classList.remove('urgent');
        return;
      }

      const elapsed = Math.floor((Date.now() - (this.state.round.stepStartedAt || Date.now())) / 1000);
      const left = Math.max(0, timerSec - elapsed);
      badge.textContent = `${left}с`;
      badge.classList.toggle('urgent', left <= 8 && left > 0);

      if (left <= 5 && left > 0 && left !== lastUrgentSec) {
        lastUrgentSec = left;
        sfx.playTick();
      }

      if (left === 0 && this.state.connection.isHost) {
        this.actions.hostOnStepTimerExpired();
      }
    }, 300);
  }

  render() {
    const { round, settings, players, me, connection } = this.state;
    const isLeaderRound = round.source === 'leader';
    const isMeLeader = isLeaderRound && round.leaderId === me.id;
    const leaderPlayer = isLeaderRound ? players.find((p) => p.id === round.leaderId) : null;

    const total = round.steps.length || 1;
    const idx = Math.min(round.stepIndex, total - 1);
    const step = round.steps[idx];

    // Step counter & progress dots
    $('draw-step-counter').textContent = isLeaderRound
      ? `👑 ШАГ ${idx + 1}`
      : `ШАГ ${idx + 1} / ${total}`;
    $('draw-step-dots').innerHTML = round.steps.map((_, i) => {
      const cls = i < idx ? 'done' : i === idx ? 'current' : '';
      return `<span class="step-dot ${cls}"></span>`;
    }).join('');

    // Show/hide Leader Dock (ONLY for the Leader!)
    $('leader-dock')?.classList.toggle('hidden', !isMeLeader);

    // Step instruction text
    const myText = isLeaderRound
      ? (step?.text || `👑 Ведущий (${leaderPlayer?.name || 'Ведущий'}) объясняет, что рисовать — слушай и рисуй!`)
      : this.getMyCurrentInstructionText();
    $('draw-step-text').textContent = myText || 'Рисуй!';

    // Instant pre-generated VoiceStudio playback when step changes (0ms delay!)
    const speakKey = `${round.id}_${idx}`;
    if (speakKey !== this.lastSpokenKey && myText) {
      this.lastSpokenKey = speakKey;
      if (settings.ttsEnabled && !isLeaderRound) {
        this.actions.playCurrentStepAudio?.(false);
      }
    }

    // Step-suggested color chips (only in color mode!)
    const colorsEl = $('draw-step-colors');
    if (settings.colorMode === 'color' && step?.colors?.length) {
      colorsEl.innerHTML = step.colors.map((hex) => `
        <button class="step-color-chip" data-step-color="${hex}" title="Выбрать цвет шага ${hex}">
          <i style="background:${hex}"></i>
          <span>${hex}</span>
        </button>
      `).join('');
      colorsEl.querySelectorAll('[data-step-color]').forEach((b) => {
        b.addEventListener('click', () => this.selectColor(b.dataset.stepColor, true));
      });
    } else {
      colorsEl.innerHTML = '';
    }

    // Previous steps collapsible history
    const histEl = $('draw-step-history');
    if (idx === 0) {
      histEl.innerHTML = '<div style="color:var(--text-muted)">Это первый шаг раунда.</div>';
    } else {
      histEl.innerHTML = round.steps.slice(0, idx).map((s, i) =>
        `<div><strong>Шаг ${i + 1}:</strong> ${escapeHtml(s.text)}</div>`
      ).join('');
    }

    // Cooperative turn / secret split banner & canvas lock
    const canDraw = isLeaderRound ? true : this.isMyTurnToDraw();
    $('canvas-stage')?.classList.toggle('is-locked', !canDraw);
    if (!canDraw) this._hideLocalCursor();
    this.engine.setConfig({
      playerId: me.id,
      stepIndex: idx,
      enabled: canDraw,
      hardcore: isMeLeader ? false : settings.hardcore,
      colorMode: settings.colorMode,
    });

    const turnBanner = $('draw-turn-banner');
    const lockOverlay = $('canvas-lock-overlay');
    if (isLeaderRound) {
      if (!isMeLeader) {
        turnBanner.classList.remove('hidden');
        $('draw-turn-text').textContent = `👑 Ведущий ${leaderPlayer?.name || ''} диктует задание (и может рисовать полупрозрачные подсказки поверх холста)!`;
        $('draw-turn-badge').textContent = settings.gameMode === 'shared' ? 'Общий холст' : 'Свой холст';
      } else {
        turnBanner.classList.add('hidden');
      }
      lockOverlay.classList.add('hidden');
    } else if (settings.gameMode === 'shared') {
      turnBanner.classList.remove('hidden');
      if (settings.sharedSubMode === 'relay' && players.length > 1) {
        const activeP = players[idx % players.length];
        if (activeP?.id === me.id) {
          $('draw-turn-text').textContent = '✏️ Эстафета: СЕЙЧАС ТВОЙ ХОД! Остальные смотрят в прямом эфире.';
          $('draw-turn-badge').textContent = 'Твой ход';
          lockOverlay.classList.add('hidden');
        } else {
          $('draw-turn-text').textContent = `👀 Эстафета: сейчас рисует ${activeP?.name || 'игрок'} — наблюдай за появлением линий!`;
          $('draw-turn-badge').textContent = 'Наблюдение';
          $('canvas-lock-text').textContent = `Сейчас рисует ${activeP?.name || 'игрок'}...`;
          lockOverlay.classList.remove('hidden');
        }
      } else if (settings.sharedSubMode === 'split') {
        $('draw-turn-text').textContent = '🤫 Секретные части: у каждого на этом шаге СВОЯ скрытая инструкция на общем холсте!';
        $('draw-turn-badge').textContent = 'Общий холст';
        lockOverlay.classList.add('hidden');
      } else {
        $('draw-turn-text').textContent = '🤝 Общий холст: рисуете все вместе в реальном времени!';
        $('draw-turn-badge').textContent = 'Все сразу';
        lockOverlay.classList.add('hidden');
      }
    } else {
      turnBanner.classList.add('hidden');
      lockOverlay.classList.add('hidden');
    }

    // Ready button state
    const isReady = round.readyIds.includes(me.id);
    const readyBtn = $('btn-step-ready');
    const isLast = idx >= total - 1;
    if (isLeaderRound) {
      readyBtn.classList.toggle('hidden', isMeLeader);
      if (!isMeLeader) {
        readyBtn.disabled = false;
        readyBtn.textContent = isReady ? '✓ Готов к след. шагу' : '✓ Готово';
        readyBtn.className = isReady ? 'btn btn-lg' : 'btn btn-success btn-lg';
      }
    } else {
      readyBtn.classList.remove('hidden');
      if (settings.gameMode === 'shared' && settings.sharedSubMode === 'relay' && !canDraw) {
        readyBtn.disabled = true;
        readyBtn.textContent = 'Ждём ход...';
        readyBtn.className = 'btn btn-lg';
      } else {
        readyBtn.disabled = false;
        readyBtn.textContent = isReady
          ? '✓ Ожидание других...'
          : isLast
            ? '🏁 Завершить!'
            : '✓ Готово';
        readyBtn.className = isReady ? 'btn btn-lg' : 'btn btn-success btn-lg';
      }
    }

    // Players ready status chips under canvas
    const activeRelayId = !isLeaderRound && settings.gameMode === 'shared' && settings.sharedSubMode === 'relay' && players.length > 0
      ? players[idx % players.length]?.id
      : null;

    $('draw-players-strip').innerHTML = players.map((p) => {
      if (isLeaderRound && p.id === round.leaderId) {
        return `<span class="ready-chip is-turn">👑 ${escapeHtml(p.name)}</span>`;
      }
      const done = round.readyIds.includes(p.id);
      const isTurn = activeRelayId && activeRelayId === p.id;
      const cls = done ? 'is-ready' : isTurn ? 'is-turn' : '';
      const icon = done ? '✅' : isTurn ? '✏️' : '🎨';
      return `<span class="ready-chip ${cls}">${icon} ${escapeHtml(p.name)}</span>`;
    }).join('');

    // Host force-skip button (hidden in Leader Mode since Leader controls steps & finish)
    $('btn-host-force-next')?.classList.toggle('hidden', !connection.isHost || isLeaderRound);

    this.updateHistoryButtons(this.engine.getHistoryState());
    this._renderGrid();
    this._updateBrushPreview();
  }
}
