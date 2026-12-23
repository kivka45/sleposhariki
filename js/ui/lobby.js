/**
 * Lobby & Blind Puzzle Studio UI Controller for «Слепошарики».
 */

import { PHOTO_CATEGORIES, fetchBlindWikimediaPack, buildBlindLocalFilesPack } from '../gemini/wikimedia.js';
import { buildBlindPackPdf, triggerBlobDownload } from '../gemini/pdf-builder.js';
import { buildPdfPackPrompt, buildQuickBlindSvgPrompt } from '../gemini/prompts.js?v=5';
import { parseGeminiResponse } from '../gemini/parser.js';
import { BUILTIN_PUZZLES, pickRandomBuiltinPuzzles } from '../puzzles-builtin.js?v=5';
import { tts, countVoicedSteps } from './tts.js?v=5';

const $ = (id) => document.getElementById(id);

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

export class LobbyUI {
  constructor({ state, actions }) {
    this.state = state;
    this.actions = actions;
    this.activeSource = 'builtin';
    this.lastPdfPrompt = '';
    this.pregenAbort = null;
    this.leaderUploadData = null; // { imageData, filename }
    this._initCategories();
    this._bindEvents();
    setInterval(() => {
      if (this.state.view === 'lobby' && this.state.connection.mode === 'online') {
        this.renderNetDiagnostics();
      }
    }, 2000);
  }

  _initCategories() {
    const sel = $('pdf-category');
    if (!sel) return;
    sel.innerHTML = PHOTO_CATEGORIES
      .map((c) => `<option value="${c.id}">${c.label}</option>`)
      .join('');
  }

  _bindEvents() {
    // Copy room code & invite link
    $('btn-copy-code')?.addEventListener('click', async () => {
      if (!this.state.connection.roomCode) return;
      await copyToClipboard(this.state.connection.roomCode);
      this.actions.toast(`Код ${this.state.connection.roomCode} скопирован!`);
    });

    $('btn-copy-link')?.addEventListener('click', async () => {
      const code = this.state.connection.roomCode;
      if (!code) return;
      const url = `${location.origin}${location.pathname}#room=${code}`;
      await copyToClipboard(url);
      this.actions.toast('Ссылка-приглашение скопирована! Отправь её друзьям.');
    });

    $('btn-lobby-reconnect')?.addEventListener('click', () => {
      this.actions.forceReconnect?.();
    });

    // Segmented settings controls
    document.querySelectorAll('#lobby-settings-controls .seg').forEach((seg) => {
      const key = seg.dataset.setting;
      seg.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn || !this.state.connection.isHost) return;
        const raw = btn.dataset.val;
        const val = key === 'timerSec' ? Number(raw) : raw;
        this.actions.updateSetting(key, val);
      });
    });

    // Toggle switches
    $('toggle-hardcore')?.addEventListener('change', (e) => {
      if (!this.state.connection.isHost) return;
      this.actions.updateSetting('hardcore', e.target.checked);
    });
    $('toggle-guess-phase')?.addEventListener('change', (e) => {
      if (!this.state.connection.isHost) return;
      this.actions.updateSetting('guessPhase', e.target.checked);
    });
    $('toggle-tts')?.addEventListener('change', (e) => {
      this.actions.updateLocalTts(e.target.checked);
    });

    // Source tabs
    $('source-tabs')?.addEventListener('click', (e) => {
      const tab = e.target.closest('.source-tab');
      if (!tab) return;
      this.activeSource = tab.dataset.source;
      this._renderSourceTabs();
    });

    // Built-in deck buttons
    $('btn-add-builtin-one')?.addEventListener('click', () => this._addBuiltins(1));
    $('btn-add-builtin-three')?.addEventListener('click', () => this._addBuiltins(3));

    // Blind PDF Pack from Wikimedia
    $('btn-build-pdf-wiki')?.addEventListener('click', () => this._buildPdfPack('wiki'));
    $('btn-build-pdf-local')?.addEventListener('click', () => $('input-blind-local-files')?.click());
    $('input-blind-local-files')?.addEventListener('change', (e) => {
      if (e.target.files?.length) {
        this._buildPdfPack('local', e.target.files);
        e.target.value = '';
      }
    });
    $('btn-recopy-pdf-prompt')?.addEventListener('click', async () => {
      if (!this.lastPdfPrompt) return;
      await copyToClipboard(this.lastPdfPrompt);
      this.actions.toast('Промпт скопирован в буфер обмена!');
    });
    $('btn-parse-pdf-json')?.addEventListener('click', () => this._parseAndAdd('pdf'));

    // Quick Blind SVG mode
    $('btn-copy-svg-prompt')?.addEventListener('click', async () => {
      const prompt = buildQuickBlindSvgPrompt({
        roundsCount: Number($('svg-rounds-count')?.value || 3),
        stepsCount: Number($('svg-steps-count')?.value || 8),
        topic: $('svg-topic')?.value.trim() || undefined,
        colorMode: this.state.settings.colorMode,
        gridMode: this.state.settings.gridMode,
        difficulty: this.state.settings.difficulty,
        includeSplitParts: true,
      });
      await copyToClipboard(prompt);
      this.actions.toast('Слепой промпт скопирован! Вставь его в чат Gemini.');
    });
    $('btn-parse-svg-json')?.addEventListener('click', () => this._parseAndAdd('svg'));

    // Live Leader Mode controls in Lobby
    $('select-leader-ref-mode')?.addEventListener('change', () => this._renderLeaderPanel());
    $('select-leader-player')?.addEventListener('change', () => this._renderLeaderPanel());
    $('btn-leader-lobby-file')?.addEventListener('click', () => $('input-leader-lobby-file')?.click());
    $('input-leader-lobby-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const dataUrl = await compressUploadedFileTo43(file);
        this.leaderUploadData = { imageData: dataUrl, filename: file.name };
        $('leader-lobby-file-status').textContent = `✅ Фото загружено (${file.name})`;
        this.actions.toast('Фото для Ведущего загружено! (Игроки его не увидят до финала)');
      } catch {
        this.actions.toast('Не удалось открыть это изображение', true);
      }
      e.target.value = '';
    });
    $('btn-start-leader-round')?.addEventListener('click', () => {
      const leaderId = $('select-leader-player')?.value || this.state.me.id;
      const refMode = $('select-leader-ref-mode')?.value || 'builtin';
      const customTitle = $('input-leader-lobby-title')?.value.trim() || '';
      this.actions.startLeaderRound?.({
        leaderId,
        refMode,
        imageData: refMode === 'upload' ? this.leaderUploadData?.imageData || null : null,
        title: customTitle,
      });
    });

    // VoiceStudio auto-pregenerate toggle & manual queue voicing
    $('toggle-auto-pregen')?.addEventListener('change', (e) => {
      tts.updateConfig({ autoPregenOnAdd: e.target.checked });
      if (e.target.checked && !tts.config.vsVoice) {
        this.actions.openTtsModal?.();
      }
    });
    $('btn-source-tts-config')?.addEventListener('click', () => {
      this.actions.openTtsModal?.();
    });
    $('btn-cancel-pregen')?.addEventListener('click', () => {
      if (this.pregenAbort) this.pregenAbort.abort();
    });
    $('btn-voice-all-queue')?.addEventListener('click', () => {
      const unvoiced = this.state.queue.filter((r) => {
        const { voiced, total } = countVoicedSteps(r);
        return voiced < total;
      });
      if (unvoiced.length > 0) this.pregenerateQueueRounds(unvoiced);
    });

    // Queue management + Import/Export pack
    $('btn-clear-queue')?.addEventListener('click', () => {
      this.state.queue = [];
      this.render();
      this.actions.broadcastState();
    });

    $('btn-export-pack')?.addEventListener('click', () => this._exportQueuePack());
    $('btn-import-pack')?.addEventListener('click', () => $('input-import-pack')?.click());
    $('input-import-pack')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) {
        this._importQueuePack(file);
        e.target.value = '';
      }
    });

    // Start Round
    $('btn-start-round')?.addEventListener('click', () => {
      this.actions.startNextRound();
    });
  }

  async _addBuiltins(count) {
    let added = [];
    const picked = pickRandomBuiltinPuzzles({
      count,
      difficulty: this.state.settings.difficulty,
      excludeIds: this.state.usedBuiltinIds,
    });
    if (picked.length === 0) {
      this.state.usedBuiltinIds.clear();
      added = pickRandomBuiltinPuzzles({ count, difficulty: this.state.settings.difficulty });
      this.state.queue.push(...added);
      added.forEach((p) => this.state.usedBuiltinIds.add(p.builtinId));
      this.actions.toast(`Колода перемешана заново! Добавлено раундов: ${added.length}`);
    } else {
      added = picked;
      this.state.queue.push(...added);
      added.forEach((p) => this.state.usedBuiltinIds.add(p.builtinId));
      this.actions.toast(`Добавлено вслепую: ${added.length} 🔒`);
    }
    this.render();
    this.actions.broadcastState();
    if (tts.config.autoPregenOnAdd && added.length > 0) {
      await this.pregenerateQueueRounds(added);
    }
  }

  async _buildPdfPack(source, files = null) {
    const count = Number($('pdf-photo-count')?.value || 3);
    const category = $('pdf-category')?.value || 'all';
    const stepsCount = Number($('pdf-steps-count')?.value || 8);
    const gridMode = 'none'; // Clean natural photos without grid coordinates so instructions stay abstract & fun!
    const statusEl = $('pdf-status-line');
    const btnWiki = $('btn-build-pdf-wiki');
    const btnLocal = $('btn-build-pdf-local');

    btnWiki.disabled = true;
    btnLocal.disabled = true;
    statusEl.textContent = '⏳ Собираем фото вслепую (без показа на экране)...';

    try {
      const onProgress = (done, total, msg) => {
        statusEl.textContent = `⏳ ${msg} (${done}/${total})`;
      };
      const photos = source === 'local'
        ? await buildBlindLocalFilesPack({ files, count, gridMode, onProgress })
        : await fetchBlindWikimediaPack({ count, category, gridMode, onProgress });

      const packId = Math.random().toString(36).slice(2, 6).toUpperCase();
      statusEl.textContent = '⏳ Упаковываем защищённый PDF с обложкой-замком...';

      const pdfBlob = buildBlindPackPdf({
        packId,
        photoJpegs: photos.map((p) => p.pdfJpegBytes),
        gridMode,
      });

      // Store ONLY clean originals secretly in memory — NEVER displayed!
      this.state.pendingPdfPack = {
        packId,
        gridMode,
        photos: photos.map((p) => ({
          photoIndex: p.photoIndex,
          cleanDataUrl: p.cleanDataUrl,
          fallbackTitle: p.fallbackTitle,
        })),
      };

      triggerBlobDownload(pdfBlob, `sleposhariki-secret-${packId}.pdf`);

      const prompt = buildPdfPackPrompt({
        packId,
        photoCount: photos.length,
        colorMode: this.state.settings.colorMode,
        gridMode,
        difficulty: this.state.settings.difficulty,
        stepsCount,
        includeSplitParts: true,
      });
      this.lastPdfPrompt = prompt;
      await copyToClipboard(prompt);

      $('btn-recopy-pdf-prompt')?.classList.remove('hidden');
      statusEl.innerHTML =
        `✅ <strong>PDF скачан</strong> (<code>sleposhariki-secret-${packId}.pdf</code>, спрятано фото: ${photos.length}) ` +
        `и <strong>промпт уже скопирован</strong>! Перетащи PDF в чат Gemini и вставь промпт.`;
      this.actions.toast('PDF скачан и промпт скопирован! Кидай в Gemini.');
    } catch (err) {
      statusEl.textContent = `❌ ${err.message || 'Не удалось собрать пак'}`;
      this.actions.toast(err.message || 'Ошибка сборки PDF', true);
    } finally {
      btnWiki.disabled = false;
      btnLocal.disabled = false;
    }
  }

  async _parseAndAdd(mode) {
    const ta = mode === 'pdf' ? $('input-gemini-pdf-json') : $('input-gemini-svg-json');
    const raw = ta?.value?.trim();
    if (!raw) {
      this.actions.toast('Сначала вставь ответ от Gemini!', true);
      return;
    }

    try {
      const res = parseGeminiResponse(raw, mode === 'pdf' ? this.state.pendingPdfPack : null);
      this.state.queue.push(...res.rounds);
      ta.value = '';
      if (mode === 'pdf' && res.matchedPhotos > 0) {
        this.actions.toast(`Успешно склеено с реальными фото: ${res.matchedPhotos} 🔒 Никаких спойлеров!`);
      } else {
        this.actions.toast(`Добавлено засекреченных раундов от Gemini: ${res.rounds.length} 🔒`);
      }
      this.render();
      this.actions.broadcastState();
      if (tts.config.autoPregenOnAdd && res.rounds.length > 0) {
        await this.pregenerateQueueRounds(res.rounds);
      }
    } catch (err) {
      this.actions.toast(err.message || 'Ошибка разбора JSON', true);
    }
  }

  /**
   * Pre-generates VoiceStudio audio for a list of blind rounds with a spoiler-free progress bar.
   */
  async pregenerateQueueRounds(rounds) {
    if (!rounds?.length) return;
    if (this.pregenAbort) {
      this.actions.toast('Озвучка уже идёт — дождись завершения или останови её', true);
      return;
    }

    const box = $('tts-pregen-box');
    const statusEl = $('tts-pregen-status');
    const fillEl = $('tts-pregen-fill');
    const startBtn = $('btn-start-round');

    this.pregenAbort = new AbortController();
    box?.classList.remove('hidden');
    if (fillEl) fillEl.style.width = '4%';
    if (statusEl) statusEl.textContent = '🎙️ Подключаемся к VoiceStudio...';
    if (startBtn) startBtn.disabled = true;

    try {
      const includeParts = this.state.settings.gameMode === 'shared' && this.state.settings.sharedSubMode === 'split';
      const res = await tts.pregenerateRounds(rounds, {
        colorMode: this.state.settings.colorMode,
        includeParts,
        signal: this.pregenAbort.signal,
        onProgress: ({ done, total, roundNum, roundsTotal, stepNum }) => {
          const pct = total > 0 ? Math.round((done / total) * 100) : 100;
          if (fillEl) fillEl.style.width = `${Math.max(4, pct)}%`;
          if (statusEl) {
            statusEl.textContent =
              `🎙️ Озвучиваем в VoiceStudio: раунд ${roundNum}/${roundsTotal} • шаг ${stepNum} (${done}/${total})`;
          }
        },
      });
      if (res.aborted) {
        this.actions.toast(`Озвучка остановлена (готово шагов: ${res.completed}/${res.total})`);
      } else if (res.total > 0) {
        this.actions.toast(`Готово! Озвучено шагов в VoiceStudio: ${res.completed} 🎙️ В игре запустится мгновенно!`);
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        this.actions.toast(
          `VoiceStudio недоступен: ${err.message}. Раунды остались в очереди без озвучки.`,
          true
        );
      }
    } finally {
      this.pregenAbort = null;
      box?.classList.add('hidden');
      if (startBtn) startBtn.disabled = false;
      this.render();
    }
  }

  _exportQueuePack() {
    if (this.state.queue.length === 0) {
      this.actions.toast('Очередь пуста — сначала добавь раунды!', true);
      return;
    }
    const payload = {
      app: 'sleposhariki',
      version: 1,
      exportedAt: new Date().toISOString(),
      rounds: this.state.queue.map((r) => ({
        title: r.title,
        difficulty: r.difficulty,
        source: r.source,
        imageData: r.imageData,
        imageUrl: r.imageUrl || null,
        steps: r.steps,
      })),
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    triggerBlobDownload(blob, `sleposhariki-pack-${Date.now().toString(36)}.json`);
    this.actions.toast(`Пак сохранён (${this.state.queue.length} раундов)`);
  }

  async _importQueuePack(file) {
    try {
      const text = await file.text();
      const res = parseGeminiResponse(text, null);
      this.state.queue.push(...res.rounds);
      this.render();
      this.actions.broadcastState();
      this.actions.toast(`Импортировано раундов: ${res.rounds.length} 🔒`);
    } catch (err) {
      this.actions.toast(`Ошибка импорта: ${err.message}`, true);
    }
  }

  _renderSourceTabs() {
    document.querySelectorAll('#source-tabs .source-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.source === this.activeSource);
    });
    $('source-panel-builtin')?.classList.toggle('hidden', this.activeSource !== 'builtin');
    $('source-panel-pdf')?.classList.toggle('hidden', this.activeSource !== 'pdf');
    $('source-panel-svg')?.classList.toggle('hidden', this.activeSource !== 'svg');
    $('source-panel-leader')?.classList.toggle('hidden', this.activeSource !== 'leader');
    if (this.activeSource === 'leader') this._renderLeaderPanel();
  }

  _renderLeaderPanel() {
    const selPlayer = $('select-leader-player');
    if (selPlayer) {
      const prevVal = selPlayer.value || this.state.me.id;
      selPlayer.innerHTML = this.state.players.map((p) => {
        const tag = p.id === this.state.me.id ? ' (Ты)' : '';
        return `<option value="${p.id}" ${p.id === prevVal ? 'selected' : ''}>👑 ${escapeHtml(p.name)}${tag}</option>`;
      }).join('');
    }
    const refMode = $('select-leader-ref-mode')?.value || 'builtin';
    const leaderId = selPlayer?.value || this.state.me.id;
    const isHostLeader = leaderId === this.state.me.id;
    const uploadRow = $('leader-lobby-upload-row');
    if (uploadRow) {
      uploadRow.classList.toggle('hidden', !(refMode === 'upload' && isHostLeader) && refMode !== 'free');
      $('btn-leader-lobby-file')?.classList.toggle('hidden', refMode !== 'upload' || !isHostLeader);
      if (refMode === 'upload' && !isHostLeader) {
        $('leader-lobby-file-status').textContent = 'Ведущий сам загрузит фото у себя после старта раунда!';
      } else if (refMode === 'free') {
        $('leader-lobby-file-status').textContent = '';
      }
    }
  }

  render() {
    const { connection, players, settings, queue, round } = this.state;
    const isHost = connection.isHost;

    // Online / Offline room code card
    const isOnline = connection.mode === 'online';
    $('lobby-code-block')?.classList.toggle('hidden', !isOnline);
    $('lobby-offline-note')?.classList.toggle('hidden', isOnline);
    if (isOnline && connection.roomCode) {
      $('lobby-room-code').textContent = connection.roomCode;
      const badge = $('lobby-conn-badge');
      badge.textContent = connection.status === 'connected'
        ? `Онлайн (${connection.brokerName})`
        : connection.status === 'reconnecting'
          ? 'Переподключение...'
          : 'Подключение...';
      badge.title = connection.brokerName?.includes('P2P')
        ? 'Прямое P2P-соединение + резервный Port-443 Relay активны'
        : 'Подключено через Port-443 Relay (надёжно работает на LTE/iPhone)';
      this.renderNetDiagnostics();
    } else {
      $('lobby-conn-badge').textContent = 'Локально';
    }

    // Players list
    $('lobby-player-count').textContent = String(players.length);
    const plist = $('lobby-player-list');
    plist.innerHTML = players.map((p) => {
      const initial = (p.name || '?')[0].toUpperCase();
      const tags = [];
      if (p.isHost) tags.push('<span class="pill pill-accent" style="padding:2px 7px;font-size:11px">Хост</span>');
      if (p.id === this.state.me.id) tags.push('<span class="pill" style="padding:2px 7px;font-size:11px">Ты</span>');
      return `
        <div class="player-item">
          <div class="player-avatar" style="background:${p.color}">${initial}</div>
          <span class="player-name">${escapeHtml(p.name)}</span>
          ${tags.join('')}
        </div>
      `;
    }).join('');

    // Session Scoreboard
    const scoreEntries = Object.entries(round.scores || {}).filter(([, v]) => v > 0);
    $('lobby-scores-card')?.classList.toggle('hidden', scoreEntries.length === 0);
    if (scoreEntries.length > 0) {
      const sorted = [...players].sort((a, b) => (round.scores[b.id] || 0) - (round.scores[a.id] || 0));
      $('lobby-scores-list').innerHTML = sorted.map((p, idx) => `
        <div class="player-item">
          <span style="font-weight:800;width:20px">${idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `${idx + 1}.`}</span>
          <span class="player-name">${escapeHtml(p.name)}</span>
          <span class="pill pill-accent">${round.scores[p.id] || 0} ★</span>
        </div>
      `).join('');
    }

    // Sync Settings UI
    $('guest-settings-note')?.classList.toggle('hidden', isHost);
    document.querySelectorAll('#lobby-settings-controls .seg').forEach((seg) => {
      const key = seg.dataset.setting;
      const curVal = String(settings[key]);
      seg.querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === curVal);
        btn.disabled = !isHost;
      });
    });

    $('setting-shared-submode-wrap')?.classList.toggle('hidden', settings.gameMode !== 'shared');

    const hc = $('toggle-hardcore');
    if (hc) { hc.checked = !!settings.hardcore; hc.disabled = !isHost; }
    const gp = $('toggle-guess-phase');
    if (gp) { gp.checked = !!settings.guessPhase; gp.disabled = !isHost; }
    const tt = $('toggle-tts');
    if (tt) { tt.checked = !!settings.ttsEnabled; }
    const ap = $('toggle-auto-pregen');
    if (ap) { ap.checked = !!tts.config.autoPregenOnAdd; }

    // Host-only Source Studio & Start Button
    $('lobby-source-card')?.classList.toggle('hidden', !isHost);
    $('btn-start-round')?.classList.toggle('hidden', !isHost);
    $('lobby-wait-host-msg')?.classList.toggle('hidden', isHost);

    // Remaining builtin count
    const remaining = BUILTIN_PUZZLES.length - this.state.usedBuiltinIds.size;
    const remEl = $('builtin-remaining-pill');
    if (remEl) remEl.textContent = `Новых в колоде: ${Math.max(0, remaining)} / ${BUILTIN_PUZZLES.length}`;

    // Blind Queue (NEVER reveals titles — shows VoiceStudio audio status cleanly!)
    $('queue-count-num').textContent = String(queue.length);
    $('btn-clear-queue')?.classList.toggle('hidden', queue.length === 0);
    const hasAnyUnvoiced = queue.some((r) => {
      const { voiced, total } = countVoicedSteps(r);
      return voiced < total;
    });
    $('btn-voice-all-queue')?.classList.toggle('hidden', !hasAnyUnvoiced || queue.length === 0);

    const qList = $('lobby-queue-list');
    if (queue.length === 0) {
      qList.innerHTML = `<div style="font-size:13px;color:var(--text-muted);padding:8px 4px">Очередь пуста — при нажатии «Начать раунд» автоматически выберется случайная картинка из встроенной колоды (или добавь раунды заранее выше, чтобы озвучить их в VoiceStudio).</div>`;
    } else {
      const diffLabels = { easy: 'Лёгкий', medium: 'Средний', hard: 'Сложный' };
      const srcLabels = {
        builtin: '🎲 Колода',
        'gemini-pdf': '📄 Фото PDF + Gemini',
        'gemini-svg': '✨ Gemini SVG',
        pack: '📦 Пак',
        'gemini-text': '📝 Gemini',
      };
      qList.innerHTML = queue.map((item, idx) => {
        const { voiced, total } = countVoicedSteps(item);
        const isFullyVoiced = total > 0 && voiced >= total;
        const audioBadge = isFullyVoiced
          ? `<span class="pill pill-success" style="padding:2px 8px;font-size:11.5px">🎙️ Озвучено (${voiced}/${total})</span>`
          : voiced > 0
            ? `<span class="pill" style="padding:2px 8px;font-size:11.5px">🎙️ ${voiced}/${total}</span>`
            : `<span class="pill" style="padding:2px 8px;font-size:11.5px">🔇 Без озвучки</span>`;
        return `
          <div class="queue-item" style="flex-wrap:wrap">
            <span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>#${idx + 1} 🔒 Засекречено</strong>
              <span style="color:var(--text-secondary)">${srcLabels[item.source] || '🔒'} • ${diffLabels[item.difficulty] || 'Средний'} • ${total} шагов</span>
              ${audioBadge}
            </span>
            <span style="display:flex;gap:4px;align-items:center">
              ${!isFullyVoiced ? `<button class="btn btn-sm" data-voice-q="${idx}" title="Заранее озвучить этот раунд через VoiceStudio">🎙️ Озвучить</button>` : ''}
              <button class="btn btn-ghost btn-sm" data-remove-q="${idx}" title="Убрать">✕</button>
            </span>
          </div>
        `;
      }).join('');
      qList.querySelectorAll('[data-voice-q]').forEach((b) => {
        b.addEventListener('click', () => {
          const item = this.state.queue[Number(b.dataset.voiceQ)];
          if (item) this.pregenerateQueueRounds([item]);
        });
      });
      qList.querySelectorAll('[data-remove-q]').forEach((b) => {
        b.addEventListener('click', () => {
          this.state.queue.splice(Number(b.dataset.removeQ), 1);
          this.render();
          this.actions.broadcastState();
        });
      });
    }

    this._renderSourceTabs();
  }

  renderNetDiagnostics() {
    const sumEl = $('lobby-net-diag-summary');
    const detEl = $('lobby-net-diag-detail');
    if (!sumEl || !detEl) return;
    const d = this.actions.getNetDiagnostics?.();
    if (!d) return;
    const rOpen = d.relay?.open || 0;
    const rTot = d.relay?.total || 0;
    const rxAgo = d.lastPeerRxAt ? `${Math.max(0, Math.round((Date.now() - d.lastPeerRxAt) / 1000))}с назад` : 'нет';
    sumEl.textContent = `${d.version} • Relay: ${rOpen}/${rTot} • P2P: ${d.p2pPeers} • RX: ${rxAgo}`;
    const relayLines = (d.relay?.relays || []).map((r) => {
      const icon = r.state === 'open' ? '✅' : r.state === 'connecting' ? '⏳' : '❌';
      const err = r.err ? ` [${r.err}]` : '';
      return `${icon} ${r.name} (ok:${r.ok}${r.rej ? ` rej:${r.rej}` : ''})${err}`;
    });
    const skew = d.relay?.clockOffsetSec ? ` • сдвиг часов: ${d.relay.clockOffsetSec}с` : '';
    detEl.textContent = relayLines.join('\n') + `\nP2P peers: ${d.p2pPeers} • RX пакетов: ${d.relay?.rxCount || 0}${skew}`;
  }
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function compressUploadedFileTo43(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const W = 960, H = 720;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      const srcRatio = img.naturalWidth / img.naturalHeight;
      const dstRatio = W / H;
      let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
      if (srcRatio > dstRatio) {
        sw = img.naturalHeight * dstRatio;
        sx = (img.naturalWidth - sw) / 2;
      } else {
        sh = img.naturalWidth / dstRatio;
        sy = (img.naturalHeight - sh) / 2;
      }
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Invalid image')); };
    img.src = url;
  });
}
