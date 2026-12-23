/**
 * Transparent guide grid overlay (none / 3x3 A1-C3 / 4x4 A1-D4 / center crosshair)
 * plus smooth remote player cursors for Shared Canvas mode.
 */

import { CANVAS_W, CANVAS_H } from './engine.js?v=5';

const COLS = ['A', 'B', 'C', 'D'];

export function drawGridOverlay(canvas, mode = '3x3') {
  if (!canvas) return;
  canvas.width = CANVAS_W;
  canvas.height = CANVAS_H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

  if (!mode || mode === 'none') return;

  ctx.save();
  if (mode === 'center') {
    ctx.strokeStyle = 'rgba(79, 110, 247, 0.34)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([7, 7]);
    ctx.beginPath();
    ctx.moveTo(CANVAS_W / 2, 0);
    ctx.lineTo(CANVAS_W / 2, CANVAS_H);
    ctx.moveTo(0, CANVAS_H / 2);
    ctx.lineTo(CANVAS_W, CANVAS_H / 2);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(79, 110, 247, 0.55)';
    ctx.beginPath();
    ctx.arc(CANVAS_W / 2, CANVAS_H / 2, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  const n = mode === '4x4' ? 4 : 3;
  const cellW = CANVAS_W / n;
  const cellH = CANVAS_H / n;

  ctx.strokeStyle = 'rgba(79, 110, 247, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 6]);

  for (let i = 1; i < n; i++) {
    ctx.beginPath();
    ctx.moveTo(cellW * i, 0);
    ctx.lineTo(cellW * i, CANVAS_H);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, cellH * i);
    ctx.lineTo(CANVAS_W, cellH * i);
    ctx.stroke();
  }

  ctx.setLineDash([]);
  ctx.font = '700 18px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textBaseline = 'top';

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const label = `${COLS[c]}${r + 1}`;
      const lx = c * cellW + 10;
      const ly = r * cellH + 8;

      ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.fillRect(lx - 4, ly - 2, 32, 22);
      ctx.fillStyle = 'rgba(55, 84, 219, 0.72)';
      ctx.fillText(label, lx, ly);
    }
  }
  ctx.restore();
}

export class RemoteCursorsLayer {
  constructor(containerEl) {
    this.container = containerEl;
    this.cursors = new Map(); // playerId -> { el, timeout, x, y }
    this._onResize = () => this.repositionAll();
    window.addEventListener('resize', this._onResize);
  }

  _applyTransform(entry) {
    if (!this.container || !entry) return;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    const px = (Math.max(0, Math.min(1000, entry.x)) / 1000) * w;
    const py = (Math.max(0, Math.min(1000, entry.y)) / 1000) * h;
    entry.el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%) scale(var(--inv-zoom, 1))`;
  }

  repositionAll() {
    for (const entry of this.cursors.values()) {
      this._applyTransform(entry);
    }
  }

  update(playerId, name, badgeColor, cursor) {
    if (!this.container || !cursor) return;
    let entry = this.cursors.get(playerId);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'remote-cursor';
      el.innerHTML = `<span class="remote-cursor-dot"></span><span class="remote-cursor-name"></span>`;
      this.container.appendChild(el);
      entry = { el, timeout: null, x: cursor.x, y: cursor.y };
      this.cursors.set(playerId, entry);
    }

    entry.x = cursor.x;
    entry.y = cursor.y;
    this._applyTransform(entry);
    entry.el.style.setProperty('--cursor-color', badgeColor || '#4f6ef7');
    entry.el.classList.toggle('is-drawing', !!cursor.drawing);
    entry.el.querySelector('.remote-cursor-name').textContent = name || 'Игрок';
    entry.el.style.opacity = '1';

    clearTimeout(entry.timeout);
    entry.timeout = setTimeout(() => {
      entry.el.style.opacity = '0';
    }, 5500);
  }

  clear() {
    for (const entry of this.cursors.values()) {
      clearTimeout(entry.timeout);
      entry.el.remove();
    }
    this.cursors.clear();
  }
}
