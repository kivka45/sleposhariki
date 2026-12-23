/**
 * Pro Drawing Canvas Engine for «Слепошарики».
 * Logical resolution: 960 x 720 (4:3). Normalized coordinates (0..1000) for compact sync & timelapse.
 *
 * Features:
 * - Pen (smooth quadratic Bezier with organic speed tapering)
 * - Marker (translucent uniform alpha via scratch layer — zero dark joint blotches!)
 * - Soft Brush / Airbrush (feathered radial stamps along interpolated path)
 * - Pencil / Sketch (deterministic seeded graphite grain — identical on all clients & timelapse!)
 * - Smart Flood Fill (fast scanline fill + anti-aliased edge fringe cleanup)
 * - Shapes: Line, Oval, Rectangle (outlined or filled, Shift snaps proportions)
 * - Eraser & Eyedropper
 * - Per-player non-destructive Undo / Redo via canonical ops[] replay
 * - Remote live stroke streaming layer for smooth Shared Canvas
 */

export const CANVAS_W = 960;
export const CANVAS_H = 720;

export function toNormX(px) { return Math.round((px / CANVAS_W) * 1000); }
export function toNormY(py) { return Math.round((py / CANVAS_H) * 1000); }
export function fromNormX(nx) { return (nx / 1000) * CANVAS_W; }
export function fromNormY(ny) { return (ny / 1000) * CANVAS_H; }

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1337;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hexToRgb(hex) {
  const clean = String(hex || '#111111').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

/**
 * Renders any canonical drawing operation onto a target 2D context.
 * Used identically for live commit, undo rebuild, remote ops, and timelapse playback!
 */
export function renderOp(ctx, op, scratchCanvas = null) {
  if (!op) return;
  const { tool, color = '#1A1D24', size = 8, alpha = 1, filled = false } = op;

  if (tool === 'fill') {
    const px = Math.round(fromNormX(op.x));
    const py = Math.round(fromNormY(op.y));
    floodFillCanvas(ctx, px, py, color, 40);
    return;
  }

  if (tool === 'line' || tool === 'rect' || tool === 'oval') {
    const x1 = fromNormX(op.x1);
    const y1 = fromNormY(op.y1);
    const x2 = fromNormX(op.x2);
    const y2 = fromNormY(op.y2);

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();

    if (tool === 'line') {
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    } else if (tool === 'rect') {
      const rx = Math.min(x1, x2);
      const ry = Math.min(y1, y2);
      const rw = Math.abs(x2 - x1);
      const rh = Math.abs(y2 - y1);
      if (filled) {
        ctx.fillRect(rx, ry, rw, rh);
      } else {
        ctx.strokeRect(rx, ry, rw, rh);
      }
    } else if (tool === 'oval') {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = Math.max(1, Math.abs(x2 - x1) / 2);
      const ry = Math.max(1, Math.abs(y2 - y1) / 2);
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (filled) ctx.fill();
      else ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // Freehand strokes: pen | marker | soft | pencil | eraser
  const pts = op.pts;
  if (!pts || pts.length < 2) return;

  const isMarker = tool === 'marker';
  const isSoft = tool === 'soft';
  const isPencil = tool === 'pencil';
  const isEraser = tool === 'eraser';
  const drawColor = isEraser ? '#FFFFFF' : color;

  // For semi-transparent strokes (marker or alpha < 1), render opaque onto scratch canvas first
  // then composite once with globalAlpha so overlapping joints never create dark blotches!
  const needsIsolation = !isEraser && !isSoft && !isPencil && (isMarker || alpha < 0.99);
  let target = ctx;
  let tempCanvas = null;

  if (needsIsolation) {
    tempCanvas = scratchCanvas || document.createElement('canvas');
    if (tempCanvas.width !== CANVAS_W || tempCanvas.height !== CANVAS_H) {
      tempCanvas.width = CANVAS_W;
      tempCanvas.height = CANVAS_H;
    }
    target = tempCanvas.getContext('2d');
    target.clearRect(0, 0, CANVAS_W, CANVAS_H);
  }

  target.save();
  if (!needsIsolation) target.globalAlpha = isEraser ? 1 : alpha;

  if (isSoft) {
    renderSoftBrush(target, pts, drawColor, size, alpha);
  } else if (isPencil) {
    renderGraphitePencil(target, pts, drawColor, size, alpha, op.opId || 'seed');
  } else {
    renderSmoothPath(target, pts, drawColor, isMarker ? size * 1.45 : size, isMarker ? 'square' : 'round', tool === 'pen');
  }

  target.restore();

  if (needsIsolation && tempCanvas) {
    ctx.save();
    ctx.globalAlpha = isMarker ? Math.min(alpha, 0.55) : alpha;
    ctx.drawImage(tempCanvas, 0, 0);
    ctx.restore();
    target.clearRect(0, 0, CANVAS_W, CANVAS_H);
  }
}

function renderSmoothPath(ctx, pts, color, size, cap, velocityTaper = false) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = cap;
  ctx.lineJoin = 'round';

  const count = pts.length / 2;
  if (count === 1) {
    const x = fromNormX(pts[0]);
    const y = fromNormY(pts[1]);
    ctx.beginPath();
    ctx.arc(x, y, Math.max(1, size / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  if (!velocityTaper || count < 3) {
    ctx.lineWidth = size;
    ctx.beginPath();
    let x0 = fromNormX(pts[0]);
    let y0 = fromNormY(pts[1]);
    ctx.moveTo(x0, y0);
    for (let i = 1; i < count - 1; i++) {
      const xi = fromNormX(pts[i * 2]);
      const yi = fromNormY(pts[i * 2 + 1]);
      const xn = fromNormX(pts[(i + 1) * 2]);
      const yn = fromNormY(pts[(i + 1) * 2 + 1]);
      ctx.quadraticCurveTo(xi, yi, (xi + xn) / 2, (yi + yn) / 2);
    }
    ctx.lineTo(fromNormX(pts[(count - 1) * 2]), fromNormY(pts[(count - 1) * 2 + 1]));
    ctx.stroke();
    return;
  }

  // Smooth organic Pen with gentle speed-based width variation
  let prevWidth = size;
  let lastMidX = fromNormX(pts[0]);
  let lastMidY = fromNormY(pts[1]);

  for (let i = 1; i < count; i++) {
    const xPrev = fromNormX(pts[(i - 1) * 2]);
    const yPrev = fromNormY(pts[(i - 1) * 2 + 1]);
    const xCur = fromNormX(pts[i * 2]);
    const yCur = fromNormY(pts[i * 2 + 1]);
    const midX = i === count - 1 ? xCur : (xPrev + xCur) / 2;
    const midY = i === count - 1 ? yCur : (yPrev + yCur) / 2;

    const dist = Math.hypot(xCur - xPrev, yCur - yPrev);
    const factor = Math.max(0.72, Math.min(1.12, 1.08 - dist * 0.011));
    const targetW = size * factor;
    const width = prevWidth * 0.65 + targetW * 0.35;
    prevWidth = width;

    ctx.lineWidth = Math.max(1.2, width);
    ctx.beginPath();
    ctx.moveTo(lastMidX, lastMidY);
    ctx.quadraticCurveTo(xPrev, yPrev, midX, midY);
    ctx.stroke();

    lastMidX = midX;
    lastMidY = midY;
  }
}

function renderSoftBrush(ctx, pts, color, size, alpha) {
  const [r, g, b] = hexToRgb(color);
  const radius = Math.max(6, size * 1.35);
  const step = Math.max(2, radius * 0.22);
  const stampAlpha = Math.min(0.42, alpha * 0.22);

  const drawStamp = (x, y) => {
    const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
    grad.addColorStop(0, `rgba(${r},${g},${b},${stampAlpha})`);
    grad.addColorStop(0.5, `rgba(${r},${g},${b},${stampAlpha * 0.45})`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  };

  ctx.globalAlpha = 1;
  const count = pts.length / 2;
  let px = fromNormX(pts[0]);
  let py = fromNormY(pts[1]);
  drawStamp(px, py);

  for (let i = 1; i < count; i++) {
    const nx = fromNormX(pts[i * 2]);
    const ny = fromNormY(pts[i * 2 + 1]);
    const dist = Math.hypot(nx - px, ny - py);
    const steps = Math.max(1, Math.ceil(dist / step));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      drawStamp(px + (nx - px) * t, py + (ny - py) * t);
    }
    px = nx;
    py = ny;
  }
}

function renderGraphitePencil(ctx, pts, color, size, alpha, seedStr) {
  const [r, g, b] = hexToRgb(color);
  const rng = mulberry32(hashSeed(seedStr));
  const spread = Math.max(2.2, size * 0.55);
  const dotsPerStep = Math.max(6, Math.round(size * 1.4));
  const stepDist = Math.max(1.8, size * 0.22);

  ctx.globalAlpha = 1;
  const count = pts.length / 2;
  let px = fromNormX(pts[0]);
  let py = fromNormY(pts[1]);

  const scatter = (cx, cy) => {
    for (let k = 0; k < dotsPerStep; k++) {
      const angle = rng() * Math.PI * 2;
      const rad = Math.sqrt(rng()) * spread;
      const dx = cx + Math.cos(angle) * rad;
      const dy = cy + Math.sin(angle) * rad;
      const grainAlpha = (0.14 + rng() * 0.36) * alpha;
      const dotR = 0.7 + rng() * Math.max(1.1, size * 0.14);
      ctx.fillStyle = `rgba(${r},${g},${b},${grainAlpha.toFixed(3)})`;
      ctx.fillRect(dx, dy, dotR, dotR);
    }
  };

  scatter(px, py);
  for (let i = 1; i < count; i++) {
    const nx = fromNormX(pts[i * 2]);
    const ny = fromNormY(pts[i * 2 + 1]);
    const dist = Math.hypot(nx - px, ny - py);
    const steps = Math.max(1, Math.ceil(dist / stepDist));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      scatter(px + (nx - px) * t, py + (ny - py) * t);
    }
    px = nx;
    py = ny;
  }
}

/**
 * Fast scanline Flood Fill with 1px anti-aliased fringe cleanup so hand-drawn contours
 * fill cleanly without jagged white borders.
 */
export function floodFillCanvas(ctx, startX, startY, fillHex, tolerance = 42) {
  const w = CANVAS_W;
  const h = CANVAS_H;
  if (startX < 0 || startY < 0 || startX >= w || startY >= h) return;

  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;
  const [fr, fg, fb] = hexToRgb(fillHex);

  const startIdx = (startY * w + startX) * 4;
  const sr = data[startIdx];
  const sg = data[startIdx + 1];
  const sb = data[startIdx + 2];

  // If clicking nearly identical color, skip
  if (Math.abs(sr - fr) + Math.abs(sg - fg) + Math.abs(sb - fb) <= 6) return;

  const tolSq = tolerance * tolerance * 3;
  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;

  const matches = (pos) => {
    const i = pos * 4;
    const dr = data[i] - sr;
    const dg = data[i + 1] - sg;
    const db = data[i + 2] - sb;
    return dr * dr + dg * dg + db * db <= tolSq;
  };

  const paint = (pos) => {
    const i = pos * 4;
    data[i] = fr;
    data[i + 1] = fg;
    data[i + 2] = fb;
    data[i + 3] = 255;
  };

  stack[sp++] = startY * w + startX;
  while (sp > 0) {
    const pos = stack[--sp];
    if (visited[pos]) continue;

    let x = pos % w;
    const y = (pos - x) / w;
    const rowOff = y * w;

    while (x > 0 && !visited[rowOff + x - 1] && matches(rowOff + x - 1)) x--;

    let spanAbove = false;
    let spanBelow = false;

    while (x < w && !visited[rowOff + x] && matches(rowOff + x)) {
      const p = rowOff + x;
      visited[p] = 1;
      paint(p);

      if (y > 0) {
        const up = p - w;
        const mUp = !visited[up] && matches(up);
        if (!spanAbove && mUp) { stack[sp++] = up; spanAbove = true; }
        else if (spanAbove && !mUp) spanAbove = false;
      }
      if (y < h - 1) {
        const dn = p + w;
        const mDn = !visited[dn] && matches(dn);
        if (!spanBelow && mDn) { stack[sp++] = dn; spanBelow = true; }
        else if (spanBelow && !mDn) spanBelow = false;
      }
      x++;
    }
  }

  // Soft 1-pixel anti-alias fringe blend on edge pixels adjacent to filled region
  const fringeTolSq = (tolerance + 55) * (tolerance + 55) * 3;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      if (visited[p]) continue;
      if (visited[p - 1] || visited[p + 1] || visited[p - w] || visited[p + w]) {
        const i = p * 4;
        const dr = data[i] - sr;
        const dg = data[i + 1] - sg;
        const db = data[i + 2] - sb;
        if (dr * dr + dg * dg + db * db <= fringeTolSq) {
          data[i] = (data[i] * 0.25 + fr * 0.75) | 0;
          data[i + 1] = (data[i + 1] * 0.25 + fg * 0.75) | 0;
          data[i + 2] = (data[i + 2] * 0.25 + fb * 0.75) | 0;
        }
      }
    }
  }

  ctx.putImageData(img, 0, 0);
}

/**
 * Interactive drawing surface controller with live scratch layer, remote live preview layer,
 * Undo/Redo stack, and canonical ops[] log.
 */
export class DrawingEngine {
  constructor({ mainCanvas, liveCanvas, callbacks = {} }) {
    this.mainCanvas = mainCanvas;
    this.liveCanvas = liveCanvas;
    this.mainCanvas.width = CANVAS_W;
    this.mainCanvas.height = CANVAS_H;
    this.liveCanvas.width = CANVAS_W;
    this.liveCanvas.height = CANVAS_H;

    this.ctx = mainCanvas.getContext('2d', { willReadFrequently: true });
    this.liveCtx = liveCanvas.getContext('2d');
    this.scratchCanvas = document.createElement('canvas');
    this.scratchCanvas.width = CANVAS_W;
    this.scratchCanvas.height = CANVAS_H;

    this.callbacks = callbacks;

    this.playerId = 'local';
    this.stepIndex = 0;
    this.enabled = true;
    this.hardcore = false;
    this.colorMode = 'color'; // 'color' | 'bw'

    this.tool = 'pen'; // pen | marker | soft | pencil | eraser | fill | line | rect | oval | eyedropper
    this.prevDrawTool = 'pen';
    this.color = '#1E2430';
    this.size = 7;
    this.alpha = 1;
    this.shapeFilled = false;
    this.smoothing = 0; // 0 = OFF by default (up to 0.85 when enabled)
    this.zoom = 1;
    this.panBlocked = false;

    this.ops = []; // canonical committed operations
    this.redoStack = []; // local player's undone ops
    this.remoteLiveStrokes = new Map(); // opId -> partial op object

    this.isDrawing = false;
    this.activeOp = null;
    this.activePointerId = null;
    this._smoothX = 0;
    this._smoothY = 0;
    this.opSeq = 0;

    this.clearSurface();
    this._bindEvents();
  }

  setConfig(cfg = {}) {
    if (cfg.playerId !== undefined) this.playerId = cfg.playerId;
    if (cfg.stepIndex !== undefined) this.stepIndex = cfg.stepIndex;
    if (cfg.enabled !== undefined) this.enabled = cfg.enabled;
    if (cfg.hardcore !== undefined) this.hardcore = cfg.hardcore;
    if (cfg.colorMode !== undefined) this.colorMode = cfg.colorMode;
  }

  setTool(tool) {
    if (this.hardcore && tool === 'eraser') return;
    if (tool !== 'eyedropper') this.prevDrawTool = tool;
    this.tool = tool;
  }

  setColor(color) { this.color = color; }
  setSize(size) { this.size = Math.max(1, Math.min(72, Number(size) || 6)); }
  setAlpha(alpha) { this.alpha = Math.max(0.1, Math.min(1, Number(alpha) || 1)); }
  setShapeFilled(filled) { this.shapeFilled = !!filled; }
  setSmoothing(val) { this.smoothing = Math.max(0, Math.min(0.85, Number(val) || 0)); }
  setZoom(z) { this.zoom = Math.max(1, Math.min(6, Number(z) || 1)); }
  setPanBlocked(blocked) { this.panBlocked = !!blocked; }

  /**
   * Cancels an in-progress stroke without committing (e.g. when a 2nd finger lands for pinch-zoom).
   */
  cancelActiveStroke() {
    if (!this.isDrawing) return;
    if (this.activePointerId !== null) {
      try { this.liveCanvas.releasePointerCapture(this.activePointerId); } catch {}
    }
    this.isDrawing = false;
    this.activeOp = null;
    this.activePointerId = null;
    this._redrawLiveLayer();
  }

  clearSurface() {
    this.ctx.save();
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    this.ctx.restore();
    this.liveCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  }

  resetAll() {
    this.ops = [];
    this.redoStack = [];
    this.remoteLiveStrokes.clear();
    this.isDrawing = false;
    this.activeOp = null;
    this.clearSurface();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  getHistoryState() {
    const canUndo = !this.hardcore && this.ops.some((op) => op.playerId === this.playerId);
    const canRedo = !this.hardcore && this.redoStack.length > 0;
    return { canUndo, canRedo, totalOps: this.ops.length };
  }

  _getCanvasCoords(ev) {
    const rect = this.liveCanvas.getBoundingClientRect();
    const x = ((ev.clientX - rect.left) / rect.width) * CANVAS_W;
    const y = ((ev.clientY - rect.top) / rect.height) * CANVAS_H;
    return {
      x: Math.max(0, Math.min(CANVAS_W, x)),
      y: Math.max(0, Math.min(CANVAS_H, y)),
    };
  }

  _bindEvents() {
    const el = this.liveCanvas;
    el.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    el.addEventListener('pointermove', (e) => this._onPointerMove(e));
    window.addEventListener('pointerup', (e) => this._onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this._onPointerUp(e));
  }

  _onPointerDown(ev) {
    if (!this.enabled || this.panBlocked) return;
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    ev.preventDefault();

    const { x, y } = this._getCanvasCoords(ev);
    const nx = toNormX(x);
    const ny = toNormY(y);

    // Eyedropper (explicit tool OR instant Alt+Click on desktop!) picks color from main canvas
    if (this.tool === 'eyedropper' || (ev.altKey && ev.pointerType !== 'touch')) {
      const px = Math.min(CANVAS_W - 1, Math.max(0, Math.round(x)));
      const py = Math.min(CANVAS_H - 1, Math.max(0, Math.round(y)));
      const d = this.ctx.getImageData(px, py, 1, 1).data;
      const picked = rgbToHex(d[0], d[1], d[2]);
      const keepTool = ev.altKey && this.tool !== 'eyedropper';
      this.color = picked;
      const nextTool = keepTool ? this.tool : (this.prevDrawTool || 'pen');
      this.tool = nextTool;
      this.callbacks.onColorPicked?.(picked, nextTool, keepTool);
      return;
    }

    // Flood fill commits immediately
    if (this.tool === 'fill') {
      const op = {
        opId: `${this.playerId}_${++this.opSeq}_${Date.now().toString(36)}`,
        playerId: this.playerId,
        stepIndex: this.stepIndex,
        ts: Date.now(),
        tool: 'fill',
        color: this.color,
        x: nx,
        y: ny,
      };
      this.commitLocalOp(op);
      return;
    }

    try { this.liveCanvas.setPointerCapture(ev.pointerId); } catch {}
    this.activePointerId = ev.pointerId;
    this.isDrawing = true;

    const opId = `${this.playerId}_${++this.opSeq}_${Date.now().toString(36)}`;
    if (this.tool === 'line' || this.tool === 'rect' || this.tool === 'oval') {
      this.activeOp = {
        opId,
        playerId: this.playerId,
        stepIndex: this.stepIndex,
        ts: Date.now(),
        tool: this.tool,
        color: this.color,
        size: this.size,
        alpha: this.alpha,
        filled: this.shapeFilled,
        x1: nx,
        y1: ny,
        x2: nx,
        y2: ny,
      };
    } else {
      this._smoothX = nx;
      this._smoothY = ny;
      this.activeOp = {
        opId,
        playerId: this.playerId,
        stepIndex: this.stepIndex,
        ts: Date.now(),
        tool: this.tool,
        color: this.color,
        size: this.size,
        alpha: this.alpha,
        pts: [nx, ny],
      };
      this.callbacks.onLiveStrokePoint?.(this.activeOp, nx, ny);
    }

    this._redrawLiveLayer();
    this.callbacks.onCursorMove?.({ x: nx, y: ny, drawing: true, tool: this.tool, color: this.color });
  }

  _onPointerMove(ev) {
    const { x, y } = this._getCanvasCoords(ev);
    const nx = toNormX(x);
    const ny = toNormY(y);

    if (this.enabled) {
      this.callbacks.onCursorMove?.({ x: nx, y: ny, drawing: this.isDrawing, tool: this.tool, color: this.color });
    }

    if (!this.isDrawing || !this.activeOp) return;
    if (this.activePointerId !== null && ev.pointerId !== this.activePointerId) return;
    ev.preventDefault();

    if (this.activeOp.tool === 'line' || this.activeOp.tool === 'rect' || this.activeOp.tool === 'oval') {
      let tx = nx;
      let ty = ny;
      if (ev.shiftKey) {
        const dx = tx - this.activeOp.x1;
        const dy = ty - this.activeOp.y1;
        if (this.activeOp.tool === 'line') {
          const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
          const dist = Math.hypot(dx, dy);
          tx = Math.round(this.activeOp.x1 + Math.cos(angle) * dist);
          ty = Math.round(this.activeOp.y1 + Math.sin(angle) * dist);
        } else {
          // Square / perfect circle (account for 4:3 aspect ratio in normalized coords)
          const pxDx = fromNormX(dx);
          const pxDy = fromNormY(dy);
          const side = Math.max(Math.abs(pxDx), Math.abs(pxDy));
          tx = this.activeOp.x1 + toNormX(Math.sign(pxDx || 1) * side);
          ty = this.activeOp.y1 + toNormY(Math.sign(pxDy || 1) * side);
        }
      }
      this.activeOp.x2 = Math.max(0, Math.min(1000, tx));
      this.activeOp.y2 = Math.max(0, Math.min(1000, ty));
      this._redrawLiveLayer();
      return;
    }

    // Freehand stroke point decimation (adaptive at high zoom) + optional line stabilization
    let px = nx;
    let py = ny;
    if (this.smoothing > 0) {
      const factor = 1 - this.smoothing * 0.78;
      this._smoothX += (nx - this._smoothX) * factor;
      this._smoothY += (ny - this._smoothY) * factor;
      px = Math.round(this._smoothX);
      py = Math.round(this._smoothY);
    }

    const pts = this.activeOp.pts;
    const lx = pts[pts.length - 2];
    const ly = pts[pts.length - 1];
    const minDist = Math.max(1.2, 3 / this.zoom);
    if (Math.hypot(px - lx, py - ly) < minDist) return;

    pts.push(px, py);
    this._redrawLiveLayer();
    this.callbacks.onLiveStrokePoint?.(this.activeOp, px, py);
  }

  _onPointerUp(ev) {
    if (!this.isDrawing || !this.activeOp) return;
    if (this.activePointerId !== null && ev.pointerId !== this.activePointerId) return;

    // If line stabilization was active, gently close the tiny tail gap to the final pointer position
    if (this.smoothing > 0 && Array.isArray(this.activeOp.pts) && ev.clientX !== undefined) {
      const { x, y } = this._getCanvasCoords(ev);
      const fx = toNormX(x);
      const fy = toNormY(y);
      const pts = this.activeOp.pts;
      const lx = pts[pts.length - 2];
      const ly = pts[pts.length - 1];
      if (Math.hypot(fx - lx, fy - ly) >= 2 && Math.hypot(fx - lx, fy - ly) < 35) {
        pts.push(Math.round((lx + fx) / 2), Math.round((ly + fy) / 2));
      }
    }

    const finished = this.activeOp;
    this.isDrawing = false;
    this.activeOp = null;
    this.activePointerId = null;
    try { this.liveCanvas.releasePointerCapture(ev.pointerId); } catch {}

    this.commitLocalOp(finished);
    this._redrawLiveLayer();
  }

  commitLocalOp(op) {
    // Simplify excessively dense strokes slightly while preserving curve fidelity
    if (op.pts && op.pts.length > 600) {
      op.pts = simplifyFlatPoints(op.pts, 2.2);
    }
    this.ops.push(op);
    this.redoStack = [];
    renderOp(this.ctx, op, this.scratchCanvas);
    this.callbacks.onCommitOp?.(op);
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  // ---- Remote collaborative operations ----

  applyRemoteLiveDelta(batch) {
    if (!batch?.opId) return;
    let live = this.remoteLiveStrokes.get(batch.opId);
    if (!live) {
      live = {
        opId: batch.opId,
        tool: batch.tool,
        color: batch.color,
        size: batch.size,
        alpha: batch.alpha,
        pts: [],
      };
      this.remoteLiveStrokes.set(batch.opId, live);
    }
    if (Array.isArray(batch.pts)) {
      live.pts.push(...batch.pts);
    }
    this._redrawLiveLayer();
  }

  applyRemoteCommitOp(op) {
    if (!op?.opId) return;
    this.remoteLiveStrokes.delete(op.opId);
    if (this.ops.some((existing) => existing.opId === op.opId)) return;
    this.ops.push(op);
    renderOp(this.ctx, op, this.scratchCanvas);
    this._redrawLiveLayer();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  applyRemoteUndo(opId) {
    const idx = this.ops.findIndex((o) => o.opId === opId);
    if (idx === -1) return;
    this.ops.splice(idx, 1);
    this.rebuildFromOps();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  replaceAllOps(opsList) {
    this.ops = Array.isArray(opsList) ? [...opsList] : [];
    this.remoteLiveStrokes.clear();
    this.rebuildFromOps();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  mergeRemoteOps(opsList) {
    if (!Array.isArray(opsList) || opsList.length === 0) return;
    const existingIds = new Set(this.ops.map((o) => o.opId));
    let added = false;
    for (const op of opsList) {
      if (op?.opId && !existingIds.has(op.opId)) {
        this.ops.push(op);
        existingIds.add(op.opId);
        added = true;
      }
    }
    if (added) {
      this.ops.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      this.remoteLiveStrokes.clear();
      this.rebuildFromOps();
      this.callbacks.onHistoryChange?.(this.getHistoryState());
    }
  }

  undo() {
    if (this.hardcore) return null;
    for (let i = this.ops.length - 1; i >= 0; i--) {
      if (this.ops[i].playerId === this.playerId) {
        const [removed] = this.ops.splice(i, 1);
        this.redoStack.push(removed);
        this.rebuildFromOps();
        this.callbacks.onUndoOp?.(removed.opId);
        this.callbacks.onHistoryChange?.(this.getHistoryState());
        return removed.opId;
      }
    }
    return null;
  }

  redo() {
    if (this.hardcore || this.redoStack.length === 0) return null;
    const op = this.redoStack.pop();
    this.ops.push(op);
    renderOp(this.ctx, op, this.scratchCanvas);
    this.callbacks.onCommitOp?.(op);
    this.callbacks.onHistoryChange?.(this.getHistoryState());
    return op;
  }

  rebuildFromOps() {
    this.clearSurface();
    for (const op of this.ops) {
      renderOp(this.ctx, op, this.scratchCanvas);
    }
    this._redrawLiveLayer();
  }

  _redrawLiveLayer() {
    this.liveCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    for (const rOp of this.remoteLiveStrokes.values()) {
      renderOp(this.liveCtx, rOp, this.scratchCanvas);
    }
    if (this.activeOp) {
      renderOp(this.liveCtx, this.activeOp, this.scratchCanvas);
    }
  }

  exportImage(quality = 0.84) {
    return this.mainCanvas.toDataURL('image/jpeg', quality);
  }

  /**
   * Lightweight compressed preview (360x270 JPEG ~8KB) for Leader Mode live peeking.
   */
  exportPreview(maxW = 360, quality = 0.62) {
    if (!this._previewCanvas) {
      this._previewCanvas = document.createElement('canvas');
      this._previewCanvas.width = maxW;
      this._previewCanvas.height = Math.round(maxW * (CANVAS_H / CANVAS_W));
    }
    const pctx = this._previewCanvas.getContext('2d');
    pctx.fillStyle = '#FFFFFF';
    pctx.fillRect(0, 0, this._previewCanvas.width, this._previewCanvas.height);
    pctx.drawImage(this.mainCanvas, 0, 0, this._previewCanvas.width, this._previewCanvas.height);
    return this._previewCanvas.toDataURL('image/jpeg', quality);
  }

  getCompactOps() {
    return this.ops.map((op) => {
      if (!op.pts) return op;
      return {
        ...op,
        pts: op.pts.length > 260 ? simplifyFlatPoints(op.pts, 2.5) : op.pts,
      };
    });
  }
}

/**
 * Ramer-Douglas-Peucker thinning for flat [x0,y0,x1,y1,...] arrays
 * Keeps timelapses crisp while keeping network payloads super compact.
 */
function simplifyFlatPoints(flat, eps = 2.0) {
  const n = flat.length / 2;
  if (n <= 4) return flat;

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];

  while (stack.length) {
    const [s, e] = stack.pop();
    let maxDist = 0;
    let idx = s;
    const sx = flat[s * 2], sy = flat[s * 2 + 1];
    const ex = flat[e * 2], ey = flat[e * 2 + 1];
    const dx = ex - sx, dy = ey - sy;
    const lenSq = dx * dx + dy * dy;

    for (let i = s + 1; i < e; i++) {
      const px = flat[i * 2], py = flat[i * 2 + 1];
      let dist;
      if (lenSq === 0) {
        dist = Math.hypot(px - sx, py - sy);
      } else {
        const t = Math.max(0, Math.min(1, ((px - sx) * dx + (py - sy) * dy) / lenSq));
        dist = Math.hypot(px - (sx + t * dx), py - (sy + t * dy));
      }
      if (dist > maxDist) {
        maxDist = dist;
        idx = i;
      }
    }

    if (maxDist > eps && idx !== s && idx !== e) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }

  const out = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(flat[i * 2], flat[i * 2 + 1]);
  }
  return out;
}
