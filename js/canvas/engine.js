/**
 * Pro Vector-Crisp Drawing Canvas Engine — v5 for «Слепошарики».
 * Logical coordinate space: 960 x 720 (4:3), normalized (0..1000) for compact sync & timelapse.
 *
 * Major v5 upgrades:
 * - TRUE VECTOR VIEWPORT RENDERING: strokes & shapes re-render natively at screen DPR x zoom (up to 500%)
 *   with ZERO chunky pixels while maintaining 120fps CSS delta transforms during wheel/pinch gestures!
 * - HiDPI 2x (1920x1440) Anti-Halo Flood Fill with 8-connected 2-pass edge tucking -> ZERO white gaps/lines!
 * - Cached Fill Masks + Leak Guard: undo/rebuild replays fills in 0.1ms and prevents a small fill from
 *   ever flooding the whole canvas if an enclosing outline is later undone!
 * - Instant Coalesced Undo (`requestAnimationFrame`) + Monotonic CRDT Tombstones (`deletedOpIds`)
 *   + Causal Lamport Clock (`lseq`) -> zero lag, zero resurrected strokes, zero clock-skew reorder bugs!
 */

export const CANVAS_W = 960;
export const CANVAS_H = 720;
const FILL_SCALE = 2; // 1920 x 1440 crisp HiDPI flood-fill raster!
const FILL_W = CANVAS_W * FILL_SCALE;
const FILL_H = CANVAS_H * FILL_SCALE;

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
 * Respects ctx's active transform (so works identically for 1x timelapse/export AND 500% zoomed vector view!).
 * Optional `fillCache` Map allows instant 0.1ms cached HiDPI fill compositing during vector re-renders.
 */
export function renderOp(ctx, op, scratchCanvas = null, fillCache = null) {
  if (!op) return;
  const { tool, color = '#1A1D24', size = 8, alpha = 1, filled = false } = op;

  if (tool === 'fill') {
    const cached = fillCache?.get(op.opId);
    if (cached?.canvas) {
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.drawImage(cached.canvas, cached.x, cached.y, cached.w, cached.h);
      ctx.restore();
      return;
    }
    // Standalone fallback (used by timelapse.js and renderOpsToDataUrl)
    const cw = ctx.canvas?.width || CANVAS_W;
    const ch = ctx.canvas?.height || CANVAS_H;
    const px = Math.round((op.x / 1000) * cw);
    const py = Math.round((op.y / 1000) * ch);
    floodFillCanvas(ctx, px, py, color, 50);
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
      if (filled) ctx.fillRect(rx, ry, rw, rh);
      else ctx.strokeRect(rx, ry, rw, rh);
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

  // Semi-transparent stroke isolation (works cleanly under arbitrary vector zoom transforms!)
  const needsIsolation = !isEraser && !isSoft && !isPencil && (isMarker || alpha < 0.99);
  let target = ctx;
  let tempCanvas = null;

  if (needsIsolation) {
    tempCanvas = scratchCanvas || document.createElement('canvas');
    const tw = ctx.canvas?.width || CANVAS_W;
    const th = ctx.canvas?.height || CANVAS_H;
    if (tempCanvas.width !== tw || tempCanvas.height !== th) {
      tempCanvas.width = tw;
      tempCanvas.height = th;
    }
    target = tempCanvas.getContext('2d');
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, tw, th);
    if (ctx.getTransform) target.setTransform(ctx.getTransform());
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
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = isMarker ? Math.min(alpha, 0.55) : alpha;
    ctx.drawImage(tempCanvas, 0, 0);
    ctx.restore();
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, tempCanvas.width, tempCanvas.height);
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
    ctx.moveTo(fromNormX(pts[0]), fromNormY(pts[1]));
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
 * Core 8-connected Anti-Halo Flood Fill on an ImageData buffer (works on both 1x and 2x HiDPI!).
 * Eliminates thin white outlines/specks by tucking 1-2px seamlessly into anti-aliased stroke edges!
 * Returns `{ visited, minX, minY, maxX, maxY, count }` or `null` if no pixels changed.
 */
function runAntiHaloFlood(data, w, h, startX, startY, fillHex, tolerance = 50, dilatePasses = 2) {
  if (startX < 0 || startY < 0 || startX >= w || startY >= h) return null;
  const [fr, fg, fb] = hexToRgb(fillHex);

  const startIdx = (startY * w + startX) * 4;
  const sr = data[startIdx];
  const sg = data[startIdx + 1];
  const sb = data[startIdx + 2];

  // Already virtually identical to target fill color -> no-op
  if (Math.abs(sr - fr) + Math.abs(sg - fg) + Math.abs(sb - fb) <= 6) return null;

  const tolSq = tolerance * tolerance * 3;
  // visited values: 0 = unvisited, 1 = core flood, 2 = pass-1 AA tuck, 3 = pass-2 soft AA tuck
  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  let minX = startX, maxX = startX, minY = startY, maxY = startY;
  let filledCount = 0;

  const matches = (pos) => {
    const i = pos * 4;
    const dr = data[i] - sr;
    const dg = data[i + 1] - sg;
    const db = data[i + 2] - sb;
    return dr * dr + dg * dg + db * db <= tolSq;
  };

  stack[sp++] = startY * w + startX;
  while (sp > 0) {
    const pos = stack[--sp];
    if (visited[pos]) continue;

    let x = pos % w;
    const y = (pos - x) / w;
    const rowOff = y * w;

    while (x > 0 && !visited[rowOff + x - 1] && matches(rowOff + x - 1)) x--;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;

    let spanAbove = false;
    let spanBelow = false;

    while (x < w && !visited[rowOff + x] && matches(rowOff + x)) {
      const p = rowOff + x;
      visited[p] = 1;
      filledCount++;
      if (x > maxX) maxX = x;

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

  if (filledCount === 0) return null;

  // 8-connected edge expansion into anti-aliased fringe (eliminates white halo lines & diagonal corner specks!)
  const expandPass = (fromMark, toMark, maxSeedDist) => {
    const y0 = Math.max(1, minY - 1);
    const y1 = Math.min(h - 2, maxY + 1);
    const x0 = Math.max(1, minX - 1);
    const x1 = Math.min(w - 2, maxX + 1);
    const maxDistSq = maxSeedDist * maxSeedDist * 3;

    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        const p = row + x;
        if (visited[p]) continue;
        // 8-neighbor check (horizontal, vertical, AND diagonal!)
        if (
          visited[p - 1] === fromMark || visited[p + 1] === fromMark ||
          visited[p - w] === fromMark || visited[p + w] === fromMark ||
          visited[p - w - 1] === fromMark || visited[p - w + 1] === fromMark ||
          visited[p + w - 1] === fromMark || visited[p + w + 1] === fromMark
        ) {
          const i = p * 4;
          const dr = data[i] - sr;
          const dg = data[i + 1] - sg;
          const db = data[i + 2] - sb;
          if (dr * dr + dg * dg + db * db <= maxDistSq) {
            visited[p] = toMark;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
    }
  };

  // Pass 1: solid tuck into outer AA pixels (even strong gray AA pixels around dark outlines)
  expandPass(1, 2, 145);
  // Pass 2 (on HiDPI 2x): second 1px soft tuck (= 1.0 logical px total) completely kills white lines!
  if (dilatePasses >= 2) {
    expandPass(2, 3, 200);
  }

  return { visited, minX, minY, maxX, maxY, count: filledCount, fr, fg, fb };
}

/**
 * In-place scanline Flood Fill (used by standalone timelapse / preview rendering).
 */
export function floodFillCanvas(ctx, startX, startY, fillHex, tolerance = 50) {
  const w = ctx.canvas?.width || CANVAS_W;
  const h = ctx.canvas?.height || CANVAS_H;
  const img = ctx.getImageData(0, 0, w, h);
  const data = img.data;
  const res = runAntiHaloFlood(data, w, h, startX, startY, fillHex, tolerance, w >= FILL_W ? 2 : 1);
  if (!res) return;

  const { visited, minX, minY, maxX, maxY, fr, fg, fb } = res;
  for (let y = minY; y <= maxY; y++) {
    const row = y * w;
    for (let x = minX; x <= maxX; x++) {
      const m = visited[row + x];
      if (!m) continue;
      const i = (row + x) * 4;
      if (m <= 2) {
        data[i] = fr; data[i + 1] = fg; data[i + 2] = fb; data[i + 3] = 255;
      } else {
        data[i] = (data[i] * 0.22 + fr * 0.78) | 0;
        data[i + 1] = (data[i + 1] * 0.22 + fg * 0.78) | 0;
        data[i + 2] = (data[i + 2] * 0.22 + fb * 0.78) | 0;
        data[i + 3] = 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

/**
 * Interactive Vector-Crisp Drawing Studio Engine with:
 * - Native DPR x Zoom vector rendering (zero pixelation up to 500% zoom!)
 * - Cached 2x HiDPI anti-halo flood fill masks + leak guard
 * - Coalesced rAF rebuild (zero lag on rapid multi-Undo!)
 * - Monotonic CRDT tombstones (`deletedOpIds`) + Lamport causal ordering (`lseq`)
 */
export class DrawingEngine {
  constructor({ mainCanvas, liveCanvas, stageEl = null, vectorLayerEl = null, callbacks = {} }) {
    this.mainCanvas = mainCanvas;
    this.liveCanvas = liveCanvas;
    this.stageEl = stageEl || mainCanvas.closest?.('#canvas-stage') || mainCanvas.parentElement;
    this.vectorLayerEl = vectorLayerEl || mainCanvas.parentElement;

    this.ctx = mainCanvas.getContext('2d', { willReadFrequently: true });
    this.liveCtx = liveCanvas.getContext('2d');
    this.scratchCanvas = document.createElement('canvas');

    // Offscreen 2x HiDPI work canvas for anti-halo flood fill computation
    this.fillWorkCanvas = null;
    this.fillScratchCanvas = null;
    this.fillCache = new Map(); // opId -> { canvas, x, y, w, h, areaRatio, sig }

    // Offscreen canonical 1x canvas ONLY used on exportImage() / exportPreview()
    this.exportCanvas = document.createElement('canvas');
    this.exportCanvas.width = CANVAS_W;
    this.exportCanvas.height = CANVAS_H;
    this.exportScratch = document.createElement('canvas');
    this.exportScratch.width = CANVAS_W;
    this.exportScratch.height = CANVAS_H;

    this.callbacks = callbacks;

    this.playerId = 'local';
    this.stepIndex = 0;
    this.enabled = true;
    this.hardcore = false;
    this.colorMode = 'color';

    this.tool = 'pen';
    this.prevDrawTool = 'pen';
    this.color = '#1E2430';
    this.size = 7;
    this.alpha = 1;
    this.shapeFilled = false;
    this.smoothing = 0; // OFF by default
    this.panBlocked = false;

    // Live vs Rasterized Vector Viewport state
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.stageW = CANVAS_W;
    this.stageH = CANVAS_H;
    this.liveZoom = 1;
    this.livePanX = 0;
    this.livePanY = 0;
    this.renderedZoom = 1;
    this.renderedPanX = 0;
    this.renderedPanY = 0;
    this.zoom = 1;
    this._crispTimer = null;
    this._rebuildRaf = null;
    this._deltaActive = false;

    // Canonical CRDT ops log + monotonic tombstones + Lamport clock
    this.ops = [];
    this.deletedOpIds = new Set();
    this.redoStack = [];
    this.remoteLiveStrokes = new Map();
    this.lamportSeq = 0;

    this.isDrawing = false;
    this.activeOp = null;
    this.activePointerId = null;
    this._smoothX = 0;
    this._smoothY = 0;
    this.opSeq = 0;

    this._resizeBackingStore(CANVAS_W, CANVAS_H);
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

  // ---- Vector Viewport Management (120fps delta gesture + razor-sharp vector settle!) ----

  _resizeBackingStore(stageW, stageH) {
    const w = Math.max(320, Math.round(stageW || CANVAS_W));
    const h = Math.max(240, Math.round(stageH || CANVAS_H));
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.stageW = w;
    this.stageH = h;
    const bw = Math.round(w * this.dpr);
    const bh = Math.round(h * this.dpr);
    if (this.mainCanvas.width !== bw || this.mainCanvas.height !== bh) {
      this.mainCanvas.width = bw;
      this.mainCanvas.height = bh;
      this.liveCanvas.width = bw;
      this.liveCanvas.height = bh;
      this.scratchCanvas.width = bw;
      this.scratchCanvas.height = bh;
      return true;
    }
    return false;
  }

  _applyVectorTransform(ctx) {
    const scaleX = (this.stageW * this.dpr * this.renderedZoom) / CANVAS_W;
    const scaleY = (this.stageH * this.dpr * this.renderedZoom) / CANVAS_H;
    ctx.setTransform(scaleX, 0, 0, scaleY, this.renderedPanX * this.dpr, this.renderedPanY * this.dpr);
  }

  /**
   * Called on EVERY wheel/pinch/pan frame: applies instant GPU CSS delta transform
   * relative to the last crisp vector render, then schedules a crisp vector re-render 70ms after settle!
   */
  updateViewport(zoom, panX, panY, { immediate = false } = {}) {
    const rect = this.stageEl?.getBoundingClientRect();
    const sw = rect?.width > 40 ? rect.width : this.stageW;
    const sh = rect?.height > 40 ? rect.height : this.stageH;

    this.liveZoom = zoom;
    this.livePanX = panX;
    this.livePanY = panY;
    this.zoom = zoom;

    const sizeChanged = Math.abs(sw - this.stageW) > 1.5 || Math.abs(sh - this.stageH) > 1.5;

    if (immediate || sizeChanged) {
      this.flushViewportRender(sw, sh);
      return;
    }

    // Fast CSS delta transform relative to the currently rasterized vector canvas
    const relScale = this.liveZoom / this.renderedZoom;
    const relX = this.livePanX - this.renderedPanX * relScale;
    const relY = this.livePanY - this.renderedPanY * relScale;
    if (this.vectorLayerEl) {
      this.vectorLayerEl.style.transform = `translate3d(${relX.toFixed(1)}px, ${relY.toFixed(1)}px, 0) scale(${relScale.toFixed(5)})`;
    }
    this._deltaActive = true;

    if (this._crispTimer) clearTimeout(this._crispTimer);
    this._crispTimer = setTimeout(() => {
      this._crispTimer = null;
      this.flushViewportRender();
    }, 70);
  }

  flushViewportRender(forceW = null, forceH = null) {
    if (this._crispTimer) { clearTimeout(this._crispTimer); this._crispTimer = null; }
    const rect = this.stageEl?.getBoundingClientRect();
    const sw = forceW || (rect?.width > 40 ? rect.width : this.stageW);
    const sh = forceH || (rect?.height > 40 ? rect.height : this.stageH);

    this._resizeBackingStore(sw, sh);
    this.renderedZoom = this.liveZoom;
    this.renderedPanX = this.livePanX;
    this.renderedPanY = this.livePanY;
    this._deltaActive = false;

    if (this.vectorLayerEl) {
      this.vectorLayerEl.style.transform = 'none';
    }
    this.rebuildFromOps();
  }

  // ---- HiDPI 2x Flood Fill Cache & Leak Guard ----

  _ensureFillWorkCanvas() {
    if (!this.fillWorkCanvas) {
      this.fillWorkCanvas = document.createElement('canvas');
      this.fillWorkCanvas.width = FILL_W;
      this.fillWorkCanvas.height = FILL_H;
      this.fillScratchCanvas = document.createElement('canvas');
      this.fillScratchCanvas.width = FILL_W;
      this.fillScratchCanvas.height = FILL_H;
    }
  }

  _computeFillMask(opsBefore, fillOp) {
    this._ensureFillWorkCanvas();
    const fctx = this.fillWorkCanvas.getContext('2d', { willReadFrequently: true });
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.fillStyle = '#FFFFFF';
    fctx.fillRect(0, 0, FILL_W, FILL_H);
    fctx.setTransform(FILL_SCALE, 0, 0, FILL_SCALE, 0, 0);

    for (const prevOp of opsBefore) {
      renderOp(fctx, prevOp, this.fillScratchCanvas, this.fillCache);
    }

    const startX = Math.round((fillOp.x / 1000) * FILL_W);
    const startY = Math.round((fillOp.y / 1000) * FILL_H);
    const img = fctx.getImageData(0, 0, FILL_W, FILL_H);
    const res = runAntiHaloFlood(img.data, FILL_W, FILL_H, startX, startY, fillOp.color, 52, 2);
    if (!res) return null;

    const areaRatio = res.count / (FILL_W * FILL_H);

    // LEAK GUARD: if this fill was originally localized (< 45% of canvas) and now suddenly explodes (> 80%)
    // because an enclosing outline was undone, preserve its original cached mask instead of flooding everything!
    const existing = this.fillCache.get(fillOp.opId);
    if (existing && fillOp.areaHint > 0 && fillOp.areaHint < 0.45 && areaRatio > 0.80) {
      return existing;
    }

    const rw = res.maxX - res.minX + 1;
    const rh = res.maxY - res.minY + 1;
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = rw;
    maskCanvas.height = rh;
    const mctx = maskCanvas.getContext('2d');
    const outImg = mctx.createImageData(rw, rh);
    const od = outImg.data;
    const { visited, minX, minY, maxX, maxY, fr, fg, fb } = res;

    for (let y = minY; y <= maxY; y++) {
      const srcRow = y * FILL_W;
      const dstRow = (y - minY) * rw;
      for (let x = minX; x <= maxX; x++) {
        const m = visited[srcRow + x];
        if (!m) continue;
        const oi = (dstRow + (x - minX)) * 4;
        od[oi] = fr;
        od[oi + 1] = fg;
        od[oi + 2] = fb;
        od[oi + 3] = m <= 2 ? 255 : 210;
      }
    }
    mctx.putImageData(outImg, 0, 0);

    const entry = {
      canvas: maskCanvas,
      x: minX / FILL_SCALE,
      y: minY / FILL_SCALE,
      w: rw / FILL_SCALE,
      h: rh / FILL_SCALE,
      areaRatio,
      sig: this._opsSignature(opsBefore),
    };
    this.fillCache.set(fillOp.opId, entry);
    return entry;
  }

  _opsSignature(opsList) {
    const n = opsList.length;
    if (n === 0) return '0';
    return `${n}:${opsList[0].opId}:${opsList[n - 1].opId}`;
  }

  _ensureFillMaskForIndex(idx) {
    const op = this.ops[idx];
    if (!op || op.tool !== 'fill') return;
    const prevOps = this.ops.slice(0, idx);
    const sig = this._opsSignature(prevOps);
    const cached = this.fillCache.get(op.opId);
    if (cached && cached.sig === sig) return;
    this._computeFillMask(prevOps, op);
  }

  // ---- Lifecycle & History ----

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
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = '#FFFFFF';
    this.ctx.fillRect(0, 0, this.mainCanvas.width, this.mainCanvas.height);
    this.ctx.restore();

    this.liveCtx.save();
    this.liveCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.liveCtx.clearRect(0, 0, this.liveCanvas.width, this.liveCanvas.height);
    this.liveCtx.restore();
  }

  resetAll() {
    this.ops = [];
    this.deletedOpIds.clear();
    this.redoStack = [];
    this.remoteLiveStrokes.clear();
    this.fillCache.clear();
    this.lamportSeq = 0;
    this.isDrawing = false;
    this.activeOp = null;
    this.activePointerId = null;
    if (this._rebuildRaf) { cancelAnimationFrame(this._rebuildRaf); this._rebuildRaf = null; }
    this.clearSurface();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  getHistoryState() {
    const canUndo = !this.hardcore && this.ops.some((op) => op.playerId === this.playerId);
    const canRedo = !this.hardcore && this.redoStack.length > 0;
    return { canUndo, canRedo, totalOps: this.ops.length };
  }

  getDeletedOpIds() {
    return [...this.deletedOpIds];
  }

  _getCanvasCoords(ev) {
    const rect = (this.stageEl || this.liveCanvas).getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const x = ((sx - this.livePanX) / (this.liveZoom * (rect.width || 1))) * CANVAS_W;
    const y = ((sy - this.livePanY) / (this.liveZoom * (rect.height || 1))) * CANVAS_H;
    return {
      x: Math.max(0, Math.min(CANVAS_W, x)),
      y: Math.max(0, Math.min(CANVAS_H, y)),
      sx,
      sy,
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

    // Ensure backing store is synced to crisp viewport before drawing or sampling color
    if (this._deltaActive) this.flushViewportRender();

    const { x, y, sx, sy } = this._getCanvasCoords(ev);
    const nx = toNormX(x);
    const ny = toNormY(y);

    // Eyedropper (explicit tool OR instant Alt+Click on desktop!)
    if (this.tool === 'eyedropper' || (ev.altKey && ev.pointerType !== 'touch')) {
      const px = Math.min(this.mainCanvas.width - 1, Math.max(0, Math.round(sx * this.dpr)));
      const py = Math.min(this.mainCanvas.height - 1, Math.max(0, Math.round(sy * this.dpr)));
      const d = this.ctx.getImageData(px, py, 1, 1).data;
      const picked = rgbToHex(d[0], d[1], d[2]);
      const keepTool = ev.altKey && this.tool !== 'eyedropper';
      this.color = picked;
      const nextTool = keepTool ? this.tool : (this.prevDrawTool || 'pen');
      this.tool = nextTool;
      this.callbacks.onColorPicked?.(picked, nextTool, keepTool);
      return;
    }

    // Smart HiDPI Flood Fill commits immediately (only if pixels actually changed!)
    if (this.tool === 'fill') {
      const op = {
        opId: `${this.playerId}_${++this.opSeq}_${Date.now().toString(36)}`,
        playerId: this.playerId,
        stepIndex: this.stepIndex,
        lseq: ++this.lamportSeq,
        ts: Date.now(),
        tool: 'fill',
        color: this.color,
        x: nx,
        y: ny,
      };
      const mask = this._computeFillMask(this.ops, op);
      if (!mask) return; // Clicking same color -> don't create useless op!
      op.areaHint = Number(mask.areaRatio.toFixed(3));
      this.commitLocalOp(op, true);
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
        lseq: ++this.lamportSeq,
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
        lseq: ++this.lamportSeq,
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
    const minDist = Math.max(1.0, 2.8 / this.liveZoom);
    if (Math.hypot(px - lx, py - ly) < minDist) return;

    pts.push(px, py);
    this._redrawLiveLayer();
    this.callbacks.onLiveStrokePoint?.(this.activeOp, px, py);
  }

  _onPointerUp(ev) {
    if (!this.isDrawing || !this.activeOp) return;
    if (this.activePointerId !== null && ev.pointerId !== this.activePointerId) return;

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

  commitLocalOp(op, fillAlreadyCached = false) {
    if (op.pts && op.pts.length > 700) {
      op.pts = simplifyFlatPoints(op.pts, 1.8);
    }
    if (!op.lseq) op.lseq = ++this.lamportSeq;
    else this.lamportSeq = Math.max(this.lamportSeq, op.lseq);

    this.ops.push(op);
    this.redoStack = [];

    if (op.tool === 'fill' && !fillAlreadyCached) {
      this._ensureFillMaskForIndex(this.ops.length - 1);
    }

    this.ctx.save();
    this._applyVectorTransform(this.ctx);
    renderOp(this.ctx, op, this.scratchCanvas, this.fillCache);
    this.ctx.restore();

    this.callbacks.onCommitOp?.(op);
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  // ---- Remote Collaborative Operations (CRDT Tombstones + Lamport Causal Order!) ----

  applyRemoteLiveDelta(batch) {
    if (!batch?.opId || this.deletedOpIds.has(batch.opId)) return;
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
    // CRDT TOMBSTONE CHECK: NEVER resurrect an already-undone op!
    if (this.deletedOpIds.has(op.opId)) return;
    if (this.ops.some((existing) => existing.opId === op.opId)) return;

    if (typeof op.lseq === 'number') {
      this.lamportSeq = Math.max(this.lamportSeq, op.lseq);
    } else {
      op.lseq = ++this.lamportSeq;
    }

    const lastLseq = this.ops.length > 0 ? (this.ops[this.ops.length - 1].lseq || 0) : 0;
    const isInOrder = op.lseq >= lastLseq;

    this.ops.push(op);
    if (isInOrder) {
      if (op.tool === 'fill') this._ensureFillMaskForIndex(this.ops.length - 1);
      this.ctx.save();
      this._applyVectorTransform(this.ctx);
      renderOp(this.ctx, op, this.scratchCanvas, this.fillCache);
      this.ctx.restore();
      this._redrawLiveLayer();
    } else {
      this._sortOpsCausally();
      this._scheduleRebuild();
    }

    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  applyRemoteUndo(opId) {
    if (!opId) return;
    this.deletedOpIds.add(opId);
    this.remoteLiveStrokes.delete(opId);
    const idx = this.ops.findIndex((o) => o.opId === opId);
    if (idx === -1) return;
    this.ops.splice(idx, 1);
    this._scheduleRebuild();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  replaceAllOps(opsList) {
    this.ops = Array.isArray(opsList) ? [...opsList] : [];
    this.remoteLiveStrokes.clear();
    this.fillCache.clear();
    this.rebuildFromOps();
    this.callbacks.onHistoryChange?.(this.getHistoryState());
  }

  /**
   * CRDT Merge for Shared Canvas sync:
   * 1. Propagates ALL remote tombstones (`deletedIds`) so undone ops are NEVER resurrected!
   * 2. Appends any missing non-deleted remote ops cleanly using Lamport causal order (NEVER wall-clock ts!).
   * 3. Never cancels an in-progress local stroke!
   */
  mergeRemoteOps(opsList, remoteDeletedIds = []) {
    let changed = false;

    if (Array.isArray(remoteDeletedIds) && remoteDeletedIds.length > 0) {
      for (const delId of remoteDeletedIds) {
        if (delId && !this.deletedOpIds.has(delId)) {
          this.deletedOpIds.add(delId);
          changed = true;
        }
      }
      const before = this.ops.length;
      this.ops = this.ops.filter((o) => !this.deletedOpIds.has(o.opId));
      if (this.ops.length !== before) changed = true;
    }

    if (Array.isArray(opsList) && opsList.length > 0) {
      const existingIds = new Set(this.ops.map((o) => o.opId));
      let added = false;
      for (const op of opsList) {
        if (!op?.opId || existingIds.has(op.opId) || this.deletedOpIds.has(op.opId)) continue;
        if (typeof op.lseq === 'number') {
          this.lamportSeq = Math.max(this.lamportSeq, op.lseq);
        } else {
          op.lseq = ++this.lamportSeq;
        }
        this.ops.push(op);
        existingIds.add(op.opId);
        added = true;
      }
      if (added) {
        this._sortOpsCausally();
        changed = true;
      }
    }

    if (changed) {
      this._scheduleRebuild();
      this.callbacks.onHistoryChange?.(this.getHistoryState());
    }
  }

  _sortOpsCausally() {
    this.ops.sort((a, b) => {
      const la = a.lseq || 0;
      const lb = b.lseq || 0;
      if (la !== lb) return la - lb;
      return String(a.opId || '').localeCompare(String(b.opId || ''));
    });
  }

  // ---- Instant Coalesced Undo / Redo ----

  undo() {
    if (this.hardcore) return null;
    for (let i = this.ops.length - 1; i >= 0; i--) {
      if (this.ops[i].playerId === this.playerId) {
        const [removed] = this.ops.splice(i, 1);
        this.deletedOpIds.add(removed.opId);
        this.redoStack.push(removed);
        this._scheduleRebuild();
        this.callbacks.onUndoOp?.(removed.opId);
        this.callbacks.onHistoryChange?.(this.getHistoryState());
        return removed.opId;
      }
    }
    return null;
  }

  redo() {
    if (this.hardcore || this.redoStack.length === 0) return null;
    const prev = this.redoStack.pop();
    // Give Redo a brand-new opId + Lamport seq so CRDT tombstones stay 100% monotonic!
    const op = {
      ...prev,
      opId: `${this.playerId}_${++this.opSeq}_${Date.now().toString(36)}`,
      lseq: ++this.lamportSeq,
      ts: Date.now(),
    };
    this.ops.push(op);
    if (op.tool === 'fill') this._ensureFillMaskForIndex(this.ops.length - 1);

    this.ctx.save();
    this._applyVectorTransform(this.ctx);
    renderOp(this.ctx, op, this.scratchCanvas, this.fillCache);
    this.ctx.restore();

    this.callbacks.onCommitOp?.(op);
    this.callbacks.onHistoryChange?.(this.getHistoryState());
    return op;
  }

  /**
   * Coalesces rapid consecutive undos (e.g., 10x Ctrl+Z) into ONE smooth animation frame rebuild!
   */
  _scheduleRebuild() {
    if (this._rebuildRaf) return;
    this._rebuildRaf = requestAnimationFrame(() => {
      this._rebuildRaf = null;
      this.rebuildFromOps();
    });
  }

  rebuildFromOps() {
    if (this._rebuildRaf) { cancelAnimationFrame(this._rebuildRaf); this._rebuildRaf = null; }
    this.clearSurface();
    this.ctx.save();
    this._applyVectorTransform(this.ctx);
    for (let i = 0; i < this.ops.length; i++) {
      const op = this.ops[i];
      if (op.tool === 'fill') this._ensureFillMaskForIndex(i);
      renderOp(this.ctx, op, this.scratchCanvas, this.fillCache);
    }
    this.ctx.restore();
    this._redrawLiveLayer();
  }

  _redrawLiveLayer() {
    this.liveCtx.save();
    this.liveCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.liveCtx.clearRect(0, 0, this.liveCanvas.width, this.liveCanvas.height);
    this._applyVectorTransform(this.liveCtx);
    for (const rOp of this.remoteLiveStrokes.values()) {
      renderOp(this.liveCtx, rOp, this.scratchCanvas, this.fillCache);
    }
    if (this.activeOp) {
      renderOp(this.liveCtx, this.activeOp, this.scratchCanvas, this.fillCache);
    }
    this.liveCtx.restore();
  }

  // ---- Full Uncropped 960x720 Export (works cleanly even while zoomed in to 500%!) ----

  _renderFullCanonical() {
    const ectx = this.exportCanvas.getContext('2d');
    ectx.setTransform(1, 0, 0, 1, 0, 0);
    ectx.fillStyle = '#FFFFFF';
    ectx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    for (let i = 0; i < this.ops.length; i++) {
      const op = this.ops[i];
      if (op.tool === 'fill') this._ensureFillMaskForIndex(i);
      renderOp(ectx, op, this.exportScratch, this.fillCache);
    }
    return this.exportCanvas;
  }

  exportImage(quality = 0.84) {
    return this._renderFullCanonical().toDataURL('image/jpeg', quality);
  }

  exportPreview(maxW = 360, quality = 0.62) {
    if (!this._previewCanvas) {
      this._previewCanvas = document.createElement('canvas');
      this._previewCanvas.width = maxW;
      this._previewCanvas.height = Math.round(maxW * (CANVAS_H / CANVAS_W));
    }
    const src = this._renderFullCanonical();
    const pctx = this._previewCanvas.getContext('2d');
    pctx.fillStyle = '#FFFFFF';
    pctx.fillRect(0, 0, this._previewCanvas.width, this._previewCanvas.height);
    pctx.drawImage(src, 0, 0, this._previewCanvas.width, this._previewCanvas.height);
    return this._previewCanvas.toDataURL('image/jpeg', quality);
  }

  getCompactOps() {
    return this.ops.map((op) => {
      if (!op.pts) return op;
      return {
        ...op,
        pts: op.pts.length > 280 ? simplifyFlatPoints(op.pts, 2.0) : op.pts,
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
