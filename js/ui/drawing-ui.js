/**
 * Pro Drawing Studio UI Controller for «Слепошарики».
 * Handles brushes, size/opacity preview, artist palette + step colors, custom color picker,
 * keyboard shortcuts, grid toggle, TTS, timer display, reactions, and cooperative modes.
 */

import { ARTIST_PALETTE_COLOR, ARTIST_PALETTE_BW } from '../state.js';
import { drawGridOverlay } from '../canvas/grid-overlay.js';
import { tts } from './tts.js';
import { sfx } from './sound.js';
import { escapeHtml } from './lobby.js';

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

    this._bindEvents();
    this._bindShortcuts();
  }

  _bindEvents() {
    // Tool rail selection
    $('tools-rail')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.tool-btn');
      if (!btn || btn.disabled) return;
      this.selectTool(btn.dataset.tool);
    });

    // Brush size slider & presets
    $('slider-brush-size')?.addEventListener('input', (e) => {
      this.setBrushSize(Number(e.target.value));
    });
    $('size-presets')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.size-preset-btn');
      if (!btn) return;
      this.setBrushSize(Number(btn.dataset.size));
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
    });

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

  _bindShortcuts() {
    window.addEventListener('keydown', (e) => {
      if (this.state.view !== 'drawing') return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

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
  }

  onEnterRound() {
    this.localGridOverride = null;
    this.historyOpen = false;
    this.lastSpokenKey = '';
    $('draw-step-history')?.classList.add('hidden');

    // Reset sensible defaults per mode
    const isBw = this.state.settings.colorMode === 'bw';
    this.selectTool('pen');
    this.selectColor(isBw ? '#111318' : '#181c24', false);
    this.setBrushSize(7);
    this.engine.setAlpha(1);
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
