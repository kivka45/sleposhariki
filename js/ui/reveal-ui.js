/**
 * Guessing Phase, Reveal Gallery, X-Ray Comparison, Timelapse Modal, Voting,
 * and PNG Collage Export for «Слепошарики».
 */

import { CANVAS_W, CANVAS_H } from '../canvas/engine.js';
import { TimelapsePlayer } from '../canvas/timelapse.js';
import { triggerBlobDownload } from '../gemini/pdf-builder.js';
import { escapeHtml } from './lobby.js';

const $ = (id) => document.getElementById(id);

export class RevealUI {
  constructor({ state, actions }) {
    this.state = state;
    this.actions = actions;
    this.timelapse = null;
    this._bindEvents();
  }

  _bindEvents() {
    // Guessing submit
    $('btn-submit-guess')?.addEventListener('click', () => this._submitGuess());
    $('input-my-guess')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._submitGuess();
    });
    $('btn-host-reveal-now')?.addEventListener('click', () => {
      this.actions.hostEnterReveal();
    });

    // Reveal buttons
    $('btn-download-collage')?.addEventListener('click', () => this.downloadCollage());
    $('btn-reveal-steps-review')?.addEventListener('click', () => this._openStepsReview());
    $('btn-next-round')?.addEventListener('click', () => this.actions.startNextRound());
    $('btn-back-lobby')?.addEventListener('click', () => this.actions.returnToLobby());

    // Reveal reactions
    $('reveal-reaction-bar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.reaction-btn');
      if (!btn) return;
      this.actions.sendReaction(btn.dataset.emoji);
    });

    // X-ray opacity slider
    $('slider-xray-opacity')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('xray-original-img').style.opacity = String(v / 100);
      $('xray-pct').textContent = `${v}%`;
    });

    // Timelapse controls
    $('btn-tl-play')?.addEventListener('click', () => this.timelapse?.toggle());
    $('slider-tl-scrub')?.addEventListener('input', (e) => {
      this.timelapse?.seekToOp(Number(e.target.value));
    });
    $('tl-speed-seg')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn || !this.timelapse) return;
      const spd = Number(btn.dataset.speed);
      this.timelapse.setSpeed(spd);
      $('tl-speed-seg').querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
    });

    // Close modals
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) this.closeModal(bd.id);
      });
    });
  }

  closeModal(id) {
    $(id)?.classList.add('hidden');
    if (id === 'modal-timelapse') {
      this.timelapse?.pause();
    }
    if (id === 'modal-leader-peek') {
      this.actions.onLeaderPeekClosed?.();
    }
  }

  _submitGuess() {
    const input = $('input-my-guess');
    const text = input?.value?.trim();
    if (!text) {
      this.actions.toast('Напиши хоть какую-нибудь догадку 😉', true);
      return;
    }
    this.actions.submitGuess(text);
  }

  renderGuessing(myPreviewUrl) {
    const { players, round, me, connection } = this.state;
    if (myPreviewUrl) {
      $('guess-my-preview').src = myPreviewUrl;
    }
    const isLeader = round.source === 'leader' && round.leaderId === me.id;
    const myGuess = round.guesses[me.id];
    const input = $('input-my-guess');
    const btn = $('btn-submit-guess');
    if (isLeader) {
      input.value = '👑 Ты Ведущий — ждём догадки игроков!';
      input.disabled = true;
      btn.disabled = true;
      btn.textContent = 'Ведущий';
    } else if (myGuess) {
      input.value = myGuess;
      input.disabled = true;
      btn.disabled = true;
      btn.textContent = 'Отправлено ✓';
    } else {
      input.disabled = false;
      btn.disabled = false;
      btn.textContent = 'Отправить';
    }

    const guessers = round.source === 'leader'
      ? players.filter((p) => p.id !== round.leaderId)
      : players;
    $('guess-status-strip').innerHTML = guessers.map((p) => {
      const done = Boolean(round.guesses[p.id]);
      return `<span class="ready-chip ${done ? 'is-ready' : ''}">${done ? '✅' : '💭'} ${escapeHtml(p.name)}</span>`;
    }).join('');

    $('btn-host-reveal-now')?.classList.toggle('hidden', !connection.isHost);
  }

  renderReveal() {
    const { round, players, settings, connection, me } = this.state;
    const rev = round.revealed || {};

    $('reveal-title-text').textContent = rev.title || 'Секретная картинка';
    const origImg = $('reveal-original-img');
    if (rev.imageData) {
      origImg.src = rev.imageData;
      origImg.parentElement.classList.remove('hidden');
    } else {
      origImg.parentElement.classList.add('hidden');
    }

    // Guesses display
    const guessEntries = Object.entries(round.guesses || {}).filter(([, g]) => g);
    $('reveal-guesses-wrap')?.classList.toggle('hidden', guessEntries.length === 0);
    if (guessEntries.length > 0) {
      $('reveal-guesses-list').innerHTML = guessEntries.map(([pid, text]) => {
        const p = players.find((x) => x.id === pid);
        return `<div class="guess-pill"><strong>${escapeHtml(p?.name || 'Игрок')}:</strong> «${escapeHtml(text)}»</div>`;
      }).join('');
    }

    // Host navigation buttons
    $('btn-next-round')?.classList.toggle('hidden', !connection.isHost);
    $('btn-back-lobby')?.classList.toggle('hidden', !connection.isHost);

    // Scoreboard strip
    const sb = $('reveal-scoreboard');
    if (settings.gameMode === 'individual' && players.length > 1) {
      const sorted = [...players].sort((a, b) => (round.scores[b.id] || 0) - (round.scores[a.id] || 0));
      sb.innerHTML = sorted.map((p) =>
        `<span class="score-chip"><i style="width:10px;height:10px;border-radius:50%;background:${p.color};display:inline-block"></i>${escapeHtml(p.name)}: ${round.scores[p.id] || 0} ★</span>`
      ).join('');
    } else {
      sb.innerHTML = '';
    }

    // Gallery Grid
    const grid = $('reveal-gallery-grid');
    if (settings.gameMode === 'shared') {
      $('reveal-gallery-heading').textContent = 'Наш общий шедевр';
      const sharedSub = round.submissions.__shared__ || Object.values(round.submissions)[0];
      if (!sharedSub) {
        grid.innerHTML = '<div class="card">Загружаем общий рисунок...</div>';
        return;
      }

      // Compute contribution count per player
      const counts = {};
      (sharedSub.ops || []).forEach((op) => {
        counts[op.playerId] = (counts[op.playerId] || 0) + 1;
      });
      const contribHtml = players.map((p) =>
        `<span class="pill"><i style="width:8px;height:8px;border-radius:50%;background:${p.color};display:inline-block"></i>${escapeHtml(p.name)}: ${counts[p.id] || 0} штр.</span>`
      ).join('');

      grid.innerHTML = `
        <div class="drawing-card" style="max-width:680px">
          <div class="drawing-card-img-wrap" data-xray-key="__shared__">
            <img src="${sharedSub.imageData}" alt="Общий рисунок" />
          </div>
          <div class="drawing-card-body">
            <div class="drawing-card-head">
              <strong>🤝 Командный рисунок</strong>
              <div style="display:flex;gap:6px">
                ${rev.imageData ? '<button class="btn btn-sm" data-xray-key="__shared__">🔬 Рентген</button>' : ''}
                <button class="btn btn-sm btn-primary" data-tl-key="__shared__">▶️ Общий таймлапс</button>
              </div>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">${contribHtml}</div>
          </div>
        </div>
      `;
    } else {
      const galleryPlayers = round.source === 'leader'
        ? players.filter((p) => p.id !== round.leaderId || Boolean(round.submissions[p.id]?.imageData))
        : players;
      $('reveal-gallery-heading').textContent = `Рисунки игроков (${galleryPlayers.length})`;

      // Tally votes per target player
      const similarVotes = {};
      const funnyVotes = {};
      Object.values(round.votes || {}).forEach((v) => {
        if (v.similar) similarVotes[v.similar] = (similarVotes[v.similar] || 0) + 1;
        if (v.funny) funnyVotes[v.funny] = (funnyVotes[v.funny] || 0) + 1;
      });
      const myVote = round.votes?.[me.id] || {};
      const canVote = galleryPlayers.length > 1;

      grid.innerHTML = galleryPlayers.map((p) => {
        const sub = round.submissions[p.id];
        const simCnt = similarVotes[p.id] || 0;
        const funCnt = funnyVotes[p.id] || 0;
        const isMe = p.id === me.id;
        return `
          <div class="drawing-card">
            <div class="drawing-card-img-wrap" data-xray-key="${p.id}">
              ${sub?.imageData
                ? `<img src="${sub.imageData}" alt="Рисунок ${escapeHtml(p.name)}" />`
                : '<div style="display:grid;place-items:center;height:100%;color:var(--text-muted)">⏳ Получаем рисунок...</div>'
              }
            </div>
            <div class="drawing-card-body">
              <div class="drawing-card-head">
                <div style="display:flex;align-items:center;gap:8px">
                  <span class="player-avatar" style="width:26px;height:26px;font-size:12px;background:${p.color}">${(p.name || '?')[0].toUpperCase()}</span>
                  <strong>${escapeHtml(p.name)}</strong>
                </div>
                <div style="display:flex;gap:5px">
                  ${sub?.imageData && rev.imageData ? `<button class="btn btn-sm" data-xray-key="${p.id}" title="Рентген-сравнение">🔬</button>` : ''}
                  ${sub?.ops?.length ? `<button class="btn btn-sm" data-tl-key="${p.id}" title="Смотреть таймлапс">▶️</button>` : ''}
                </div>
              </div>
              ${canVote ? `
                <div class="vote-row">
                  <button class="vote-btn ${myVote.similar === p.id ? 'voted' : ''}" data-vote-cat="similar" data-vote-target="${p.id}" ${isMe ? 'disabled title="За себя голосовать нельзя"' : ''}>
                    🏆 Похоже ${simCnt > 0 ? `(${simCnt})` : ''}
                  </button>
                  <button class="vote-btn ${myVote.funny === p.id ? 'voted' : ''}" data-vote-cat="funny" data-vote-target="${p.id}" ${isMe ? 'disabled title="За себя голосовать нельзя"' : ''}>
                    😂 Смешно ${funCnt > 0 ? `(${funCnt})` : ''}
                  </button>
                </div>
              ` : ''}
            </div>
          </div>
        `;
      }).join('');
    }

    // Bind gallery buttons
    grid.querySelectorAll('[data-xray-key]').forEach((el) => {
      el.addEventListener('click', () => this.openXray(el.dataset.xrayKey));
    });
    grid.querySelectorAll('[data-tl-key]').forEach((el) => {
      el.addEventListener('click', () => this.openTimelapse(el.dataset.tlKey));
    });
    grid.querySelectorAll('[data-vote-cat]').forEach((el) => {
      el.addEventListener('click', () => {
        if (el.disabled) return;
        this.actions.castVote(el.dataset.voteCat, el.dataset.voteTarget);
      });
    });
  }

  openXray(key) {
    const rev = this.state.round.revealed;
    const sub = this.state.round.submissions[key];
    if (!rev?.imageData || !sub?.imageData) return;

    const p = this.state.players.find((x) => x.id === key);
    $('xray-modal-title').textContent = key === '__shared__'
      ? '🔬 Рентген: Общий холст vs Оригинал'
      : `🔬 Рентген: ${p?.name || 'Рисунок'} vs Оригинал`;

    $('xray-drawing-img').src = sub.imageData;
    $('xray-original-img').src = rev.imageData;
    $('xray-original-img').style.opacity = '0.45';
    $('slider-xray-opacity').value = '45';
    $('xray-pct').textContent = '45%';
    $('modal-xray').classList.remove('hidden');
  }

  openTimelapse(key) {
    const sub = this.state.round.submissions[key];
    if (!sub?.ops?.length) {
      this.actions.toast('Нет записанных штрихов для таймлапса', true);
      return;
    }

    const p = this.state.players.find((x) => x.id === key);
    $('timelapse-modal-title').textContent = key === '__shared__'
      ? '🎬 Общий таймлапс команды'
      : `🎬 Таймлапс: ${p?.name || 'Игрок'}`;

    const playersById = {};
    this.state.players.forEach((pl) => { playersById[pl.id] = pl; });

    if (!this.timelapse) {
      this.timelapse = new TimelapsePlayer({
        canvas: $('timelapse-canvas'),
        onUpdate: (st) => {
          $('btn-tl-play').textContent = st.playing ? '⏸ Пауза' : '▶ Старт';
          const scrub = $('slider-tl-scrub');
          scrub.max = String(Math.max(1, st.totalOps));
          scrub.value = String(st.currentOp);
          const authorTag = st.authorName ? `[${st.authorName}] ` : '';
          $('timelapse-caption').textContent = st.stepText
            ? `Шаг ${st.stepIndex + 1}/${st.totalSteps} ${authorTag}— ${st.stepText}`
            : 'Готово!';
        },
      });
    }

    this.timelapse.load({
      ops: sub.ops,
      steps: this.state.round.steps,
      playersById,
    });
    $('modal-timelapse').classList.remove('hidden');
    this.timelapse.play();
  }

  _openStepsReview() {
    const list = $('steps-review-list');
    list.innerHTML = (this.state.round.steps || []).map((s) =>
      `<li>${escapeHtml(s.text)}</li>`
    ).join('');
    $('modal-steps-review').classList.remove('hidden');
  }

  async downloadCollage() {
    const { round, players, settings } = this.state;
    const rev = round.revealed || {};

    const cards = [];
    if (rev.imageData) {
      cards.push({ label: `ОРИГИНАЛ: ${rev.title || ''}`, src: rev.imageData, accent: '#4f63ff' });
    }
    if (settings.gameMode === 'shared') {
      const sub = round.submissions.__shared__;
      if (sub?.imageData) cards.push({ label: 'ОБЩИЙ РИСУНОК КОМАНДЫ', src: sub.imageData, accent: '#16a36b' });
    } else {
      players.forEach((p) => {
        const sub = round.submissions[p.id];
        if (sub?.imageData) {
          const guess = round.guesses[p.id] ? ` («${round.guesses[p.id]}»)` : '';
          cards.push({ label: `${p.name}${guess}`, src: sub.imageData, accent: p.color });
        }
      });
    }

    if (cards.length === 0) return;

    const cols = cards.length <= 2 ? cards.length : cards.length <= 4 ? 2 : 3;
    const rows = Math.ceil(cards.length / cols);
    const tileW = 480;
    const tileH = 360;
    const pad = 28;
    const headerH = 84;
    const labelH = 38;

    const out = document.createElement('canvas');
    out.width = pad + cols * (tileW + pad);
    out.height = headerH + pad + rows * (tileH + labelH + pad);
    const ctx = out.getContext('2d');

    ctx.fillStyle = '#f6f7fb';
    ctx.fillRect(0, 0, out.width, out.height);

    ctx.fillStyle = '#111827';
    ctx.font = '800 32px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.fillText(`🎨 Слепошарики — ${rev.title || 'Раунд'}`, pad, 52);

    const loadImg = (src) => new Promise((res) => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = src;
    });

    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = pad + col * (tileW + pad);
      const y = headerH + row * (tileH + labelH + pad);

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x, y, tileW, tileH + labelH);
      ctx.strokeStyle = 'rgba(15,23,42,0.12)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, tileW, tileH + labelH);

      const im = await loadImg(c.src);
      if (im) ctx.drawImage(im, x, y, tileW, tileH);

      ctx.fillStyle = c.accent;
      ctx.fillRect(x, y + tileH, 6, labelH);
      ctx.fillStyle = '#111827';
      ctx.font = '700 17px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.fillText(c.label.slice(0, 44), x + 16, y + tileH + 25);
    }

    out.toBlob((blob) => {
      if (blob) {
        triggerBlobDownload(blob, `sleposhariki-${Date.now().toString(36)}.png`);
        this.actions.toast('Коллаж сохранён! 📸');
      }
    }, 'image/png');
  }
}
