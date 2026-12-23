/**
 * Слепошарики — Main Application Orchestrator.
 * Connects Home, Lobby, Pro Drawing Studio, Guessing, Reveal Gallery,
 * Encrypted MQTT Room Sync, Theme Switcher, TTS, and Sound FX.
 */

import { AVATAR_COLORS, createInitialState, saveProfile } from './state.js?v=5';
import { RoomSync, normalizeRoomCode } from './net/room-sync.js?v=5';
import { DrawingEngine, CANVAS_W, CANVAS_H, renderOp } from './canvas/engine.js?v=5';
import { RemoteCursorsLayer } from './canvas/grid-overlay.js?v=5';
import { LobbyUI, compressUploadedFileTo43, escapeHtml } from './ui/lobby.js?v=5';
import { DrawingUI } from './ui/drawing-ui.js?v=5';
import { RevealUI } from './ui/reveal-ui.js?v=5';
import { pickRandomBuiltinPuzzles } from './puzzles-builtin.js?v=5';
import { tts } from './ui/tts.js?v=5';
import { sfx } from './ui/sound.js?v=5';

const $ = (id) => document.getElementById(id);

const state = createInitialState();
let hostSecretRound = null; // Host-only hidden { roundId, title, imageData, imageUrl, source } — NEVER sent before Reveal!
let hostStepAudios = []; // Host-only pre-generated VoiceStudio audio per step (keeps state packets tiny!)
let remoteStepAudios = {}; // Guest cache of Host-broadcasted step audio: stepIndex -> { base64, mime, text }
let baseScoresBeforeRound = {}; // Prevents vote-change double-counting!
let lastTimerExpiredStep = -1;

// ---- Live Leader Mode Runtime State ----
let leaderCanvasMode = 'hint'; // 'hint' | 'personal'
let leaderHintVisible = true;
let leaderHintOps = [];
let leaderPersonalOps = [];
let leaderLocalRef = null; // { title, imageData, imageUrl } — ONLY held by the Leader!
let remoteHintOps = [];
let remoteHintLive = new Map();
let hintFlashTimer = null;
let peekSnapshots = {}; // playerId -> { imageData, strokeCount, ts }
let peekStreamTimer = null;
let peekRequesterId = null;

function isLeaderRound() {
  return state.round.source === 'leader';
}
function isMeLeader() {
  return isLeaderRound() && state.round.leaderId === state.me.id;
}

// ---- Theme & Audio Initialization ----

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;
  const btn = $('btn-theme-toggle');
  if (btn) btn.textContent = state.theme === 'dark' ? '☀️' : '🌙';
  saveProfile({ theme: state.theme });
}

function showToast(message, isError = false) {
  const stack = $('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = 'toast';
  if (isError) el.style.borderColor = 'var(--danger)';
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'all 200ms ease';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function spawnFloatingReaction(emoji, authorName = '') {
  const stage = $('reactions-stage');
  if (!stage) return;
  const el = document.createElement('div');
  el.className = 'floating-emoji';
  el.style.left = `${14 + Math.random() * 72}%`;
  el.innerHTML = `<span>${emoji}</span>${authorName ? `<small>${authorName}</small>` : ''}`;
  stage.appendChild(el);
  setTimeout(() => el.remove(), 2300);
}

// ---- Canvas & Cursors Engine ----

const cursorsLayer = new RemoteCursorsLayer($('cursors-layer'));
let lastLocalOpMutationAt = 0;

function buildSharedOpsPayload() {
  return {
    roundId: state.round.id,
    ops: engine.getCompactOps(),
    deletedIds: engine.getDeletedOpIds(),
  };
}

const engine = new DrawingEngine({
  mainCanvas: $('main-canvas'),
  liveCanvas: $('live-canvas'),
  stageEl: $('canvas-stage'),
  vectorLayerEl: $('canvas-vector-layer'),
  callbacks: {
    onLiveStrokePoint: (opMeta, nx, ny) => {
      if (state.connection.mode !== 'online') return;
      if (isMeLeader()) {
        if (leaderCanvasMode === 'hint') roomSync.queueHintPoint(opMeta, nx, ny);
        return;
      }
      if (state.settings.gameMode === 'shared') {
        roomSync.queueStrokePoint(opMeta, nx, ny);
      }
    },
    onCommitOp: (op) => {
      if (isMeLeader()) {
        if (leaderCanvasMode === 'hint') {
          leaderHintOps = [...engine.ops];
          if (state.connection.mode === 'online') roomSync.sendLeaderHintOp(op);
        } else {
          leaderPersonalOps = [...engine.ops];
        }
        return;
      }
      if (state.connection.mode === 'online' && state.settings.gameMode === 'shared') {
        lastLocalOpMutationAt = Date.now();
        roomSync.sendCommitOp(op);
      }
    },
    onUndoOp: (opId) => {
      if (isMeLeader()) {
        if (leaderCanvasMode === 'hint') {
          leaderHintOps = [...engine.ops];
          if (state.connection.mode === 'online') roomSync.sendLeaderHintUndo(opId);
        } else {
          leaderPersonalOps = [...engine.ops];
        }
        return;
      }
      if (state.connection.mode === 'online' && state.settings.gameMode === 'shared') {
        lastLocalOpMutationAt = Date.now();
        roomSync.sendUndoOp(opId);
      }
    },
    onCursorMove: (cursor) => {
      if (isMeLeader()) return;
      if (state.connection.mode === 'online' && state.settings.gameMode === 'shared') {
        roomSync.sendCursor(cursor);
      }
    },
    onColorPicked: (hex, nextTool, keepTool = false) => {
      drawingUI.selectColor(hex, true);
      if (!keepTool) drawingUI.selectTool(nextTool);
      showToast(`Цвет взят: ${hex}`);
    },
    onHistoryChange: (hist) => {
      drawingUI.updateHistoryButtons(hist);
    },
  },
});

// ---- Encrypted Multiplayer Sync ----

const roomSync = new RoomSync({
  clientId: state.me.id,
  callbacks: {
    onStatus: (status, brokerName) => {
      state.connection.status = status;
      if (brokerName) state.connection.brokerName = brokerName;
      renderTopbar();
      if (state.view === 'lobby') lobbyUI.render();
    },
    onHostReconnected: () => {
      if (state.connection.isHost) {
        broadcastHostState(false);
        if (state.view === 'drawing' && state.settings.gameMode === 'shared' && (engine.ops.length > 0 || engine.deletedOpIds.size > 0)) {
          roomSync.sendBlob('shared_ops', buildSharedOpsPayload(), null, { forceRelay: true });
        }
      }
    },
    onPeerPing: (fromId, playerInfo) => {
      if (!state.connection.isHost) return;
      const existing = state.players.find((p) => p.id === fromId);
      if (existing) {
        existing.lastSeen = Date.now();
        if (playerInfo?.name) existing.name = playerInfo.name;
        if (playerInfo?.color) existing.color = playerInfo.color;
      } else if (playerInfo?.name) {
        addOrUpdatePlayer({ ...playerInfo, id: fromId, isHost: false });
        broadcastHostState();
      }
    },
    getLocalSyncCounts: () => {
      if (state.view === 'drawing' && state.settings.gameMode === 'shared' && !isMeLeader()) {
        return { oc: engine.ops.length, dc: engine.deletedOpIds.size };
      }
      return { oc: -1, dc: 0 };
    },
    onPeerSyncCounts: (fromId, remoteOc, remoteDc) => {
      if (state.view !== 'drawing' || state.settings.gameMode !== 'shared' || isMeLeader()) return;
      // Avoid noisy sync requests during rapid local drawing/undo bursts
      if (Date.now() - lastLocalOpMutationAt < 1800) return;
      if (remoteOc !== engine.ops.length || remoteDc !== engine.deletedOpIds.size) {
        roomSync.requestOpsSync(fromId);
      }
    },
    onOpsSyncRequest: (fromId) => {
      if (state.view !== 'drawing' || state.settings.gameMode !== 'shared' || isMeLeader()) return;
      if (engine.ops.length > 0 || engine.deletedOpIds.size > 0) {
        roomSync.sendBlob('shared_ops', buildSharedOpsPayload(), fromId, { forceRelay: true });
      }
    },
    onGuestAction: (fromId, action, data) => {
      if (!state.connection.isHost) return;
      handleGuestActionAsHost(fromId, action, data);
    },
    onHostState: (snapshot) => {
      if (state.connection.isHost) return;
      applyHostStateAsGuest(snapshot);
    },
    onReaction: (fromId, emoji) => {
      const p = state.players.find((x) => x.id === fromId);
      spawnFloatingReaction(emoji, p?.name || '');
    },
    onCursor: (fromId, cursor) => {
      if (state.view !== 'drawing' || state.settings.gameMode !== 'shared') return;
      const p = state.players.find((x) => x.id === fromId);
      cursorsLayer.update(fromId, p?.name || 'Игрок', p?.color || '#4f63ff', cursor);
    },
    onLiveStrokeDelta: (_fromId, batch) => {
      if (state.view !== 'drawing' || state.settings.gameMode !== 'shared') return;
      engine.applyRemoteLiveDelta(batch);
    },
    onLiveOpCommit: (_fromId, op) => {
      if (state.settings.gameMode !== 'shared') return;
      engine.applyRemoteCommitOp(op);
    },
    onLiveOpUndo: (_fromId, opId) => {
      if (state.settings.gameMode !== 'shared') return;
      engine.applyRemoteUndo(opId);
    },
    onLiveClear: () => {
      if (state.settings.gameMode !== 'shared') return;
      engine.resetAll();
      showToast('Холст очищен');
    },
    onBlob: (fromId, kind, payload) => {
      handleIncomingBlob(fromId, kind, payload);
    },
    // Leader Mode live hints, visibility, peek, and actions
    onLeaderHintDelta: (_fromId, batch) => {
      if (state.view !== 'drawing' || isMeLeader() || !batch?.opId) return;
      let live = remoteHintLive.get(batch.opId);
      if (!live) {
        live = { ...batch, pts: [] };
        remoteHintLive.set(batch.opId, live);
      }
      if (Array.isArray(batch.pts)) live.pts.push(...batch.pts);
      redrawHintLayer();
    },
    onLeaderHintOp: (_fromId, op) => {
      if (state.view !== 'drawing' || isMeLeader() || !op?.opId) return;
      remoteHintLive.delete(op.opId);
      if (!remoteHintOps.some((x) => x.opId === op.opId)) {
        remoteHintOps.push(op);
      }
      redrawHintLayer();
    },
    onLeaderHintUndo: (_fromId, opId) => {
      if (isMeLeader()) return;
      remoteHintOps = remoteHintOps.filter((x) => x.opId !== opId);
      redrawHintLayer();
    },
    onLeaderHintClear: () => {
      if (isMeLeader()) return;
      remoteHintOps = [];
      remoteHintLive.clear();
      redrawHintLayer();
    },
    onLeaderHintVis: (_fromId, visible, flashMs) => {
      if (isMeLeader()) return;
      applyRemoteHintVisibility(visible, flashMs);
    },
    onLeaderPeek: (fromId, active) => {
      if (isMeLeader()) return;
      setPeekStreaming(active, fromId);
    },
    onLeaderAction: (fromId, action, data) => {
      handleLeaderAction(fromId, action, data);
    },
  },
});

// ---- UI Sub-Controllers ----

const actions = {
  toast: showToast,
  broadcastState: () => broadcastHostState(),
  forceReconnect: () => triggerManualReconnect(),
  getNetDiagnostics: () => roomSync.getDiagnostics(),
  onViewportResized: () => cursorsLayer.repositionAll(),

  updateSetting: (key, val) => {
    if (!state.connection.isHost) return;
    state.settings[key] = val;
    lobbyUI.render();
    broadcastHostState();
  },

  updateLocalTts: (enabled) => {
    state.settings.ttsEnabled = !!enabled;
    tts.setEnabled(state.settings.ttsEnabled);
  },

  openTtsModal: () => openTtsModal(),

  playCurrentStepAudio: (manualClick = false) => playCurrentStepAudio(manualClick),

  startNextRound: () => hostStartNextRound(),
  startLeaderRound: (opts) => hostStartLeaderRound(opts),
  returnToLobby: () => hostReturnToLobby(),

  // Leader Mode UI actions
  setLeaderCanvasMode: (mode) => setLeaderCanvasMode(mode),
  toggleLeaderHintVis: () => toggleLeaderHintVis(),
  flashLeaderHint: () => flashLeaderHint(),
  clearLeaderHint: () => clearLeaderHint(),
  openLeaderPeek: () => openLeaderPeekModal(),
  onLeaderPeekClosed: () => closeLeaderPeekStreaming(),
  leaderSendStepText: (text) => sendLeaderStepText(text),
  leaderFinishRound: () => triggerLeaderFinishRound(),
  openLeaderRefModal: () => openLeaderRefModal(),
  leaderPickLocalFile: (file) => leaderPickLocalFile(file),
  leaderPickRandomBuiltin: () => leaderPickRandomBuiltin(),

  toggleStepReady: () => {
    if (state.connection.isHost) {
      togglePlayerReadyAsHost(state.me.id);
    } else {
      roomSync.sendGuestAction('toggle_ready', { stepIndex: state.round.stepIndex });
    }
    sfx.playReady();
  },

  hostForceNextStep: () => {
    if (!state.connection.isHost) return;
    hostAdvanceStepOrFinish();
  },

  hostOnStepTimerExpired: () => {
    if (!state.connection.isHost || isLeaderRound()) return;
    if (lastTimerExpiredStep === state.round.stepIndex) return;
    lastTimerExpiredStep = state.round.stepIndex;
    hostAdvanceStepOrFinish();
  },

  clearCanvas: () => {
    engine.resetAll();
    if (isMeLeader()) {
      if (leaderCanvasMode === 'hint') {
        leaderHintOps = [];
        if (state.connection.mode === 'online') roomSync.sendLeaderHintClear();
      } else {
        leaderPersonalOps = [];
      }
      return;
    }
    if (state.connection.mode === 'online' && state.settings.gameMode === 'shared') {
      roomSync.sendClearCanvas();
    }
  },

  sendReaction: (emoji) => {
    spawnFloatingReaction(emoji, state.me.name);
    if (state.connection.mode === 'online') {
      roomSync.sendReaction(emoji);
    }
  },

  submitGuess: (text) => {
    if (state.connection.isHost) {
      recordGuessAsHost(state.me.id, text);
    } else {
      state.round.guesses[state.me.id] = text;
      revealUI.renderGuessing();
      roomSync.sendGuestAction('guess', { roundId: state.round.id, text });
    }
  },

  hostEnterReveal: () => hostEnterReveal(),

  castVote: (category, targetId) => {
    if (state.connection.isHost) {
      recordVoteAsHost(state.me.id, category, targetId);
    } else {
      roomSync.sendGuestAction('vote', { roundId: state.round.id, category, targetId });
    }
  },
};

const lobbyUI = new LobbyUI({ state, actions });
const drawingUI = new DrawingUI({ state, engine, actions });
const revealUI = new RevealUI({ state, actions });

// ---- View Switching & Topbar ----

function setView(nextView) {
  const prev = state.view;
  state.view = nextView;
  if (prev === 'drawing' && nextView !== 'drawing') {
    drawingUI.onLeaveDrawing();
    setPeekStreaming(false, null);
    closeLeaderPeekStreaming();
  }

  ['home', 'lobby', 'drawing', 'guessing', 'reveal'].forEach((v) => {
    $(`view-${v}`)?.classList.toggle('hidden', v !== nextView);
  });

  renderTopbar();
  if (nextView === 'lobby') lobbyUI.render();
  if (nextView === 'drawing') drawingUI.render();
  if (nextView === 'guessing') revealUI.renderGuessing();
  if (nextView === 'reveal') revealUI.renderReveal();
}

function renderTopbar() {
  const inSession = state.view !== 'home';
  const isOnline = state.connection.mode === 'online' && state.connection.roomCode;

  $('btn-leave-room')?.classList.toggle('hidden', !inSession);
  $('topbar-room-pill')?.classList.toggle('hidden', !isOnline);
  $('btn-reconnect-room')?.classList.toggle('hidden', !isOnline);

  if (isOnline) {
    $('topbar-room-code').textContent = state.connection.roomCode;
    const dot = $('topbar-status-dot');
    dot.className = `status-dot ${state.connection.status}`;
    $('topbar-room-pill').title = `Код: ${state.connection.roomCode} (${state.connection.brokerName || 'Онлайн'}) — нажмите, чтобы скопировать`;
  }

  const modePill = $('topbar-mode-pill');
  if (state.view === 'drawing') {
    modePill.classList.remove('hidden');
    const modeTxt = state.settings.gameMode === 'shared' ? 'Общий холст' : 'Свой холст';
    const colTxt = state.settings.colorMode === 'bw' ? 'Ч/Б' : 'Цвет';
    const hcTxt = state.settings.hardcore ? ' • 🔥' : '';
    modePill.textContent = `${modeTxt} • ${colTxt}${hcTxt}`;
  } else {
    modePill.classList.add('hidden');
  }
}

// ---- Host Authoritative Logic ----

function syncExpectedPeers() {
  roomSync.setExpectedOtherPeers(Math.max(0, state.players.length - 1));
}

function triggerManualReconnect() {
  if (state.connection.mode !== 'online' || !state.connection.roomCode) return;
  roomSync.forceReconnect();
  if (state.view === 'drawing' && state.settings.gameMode === 'shared' && (engine.ops.length > 0 || engine.deletedOpIds.size > 0)) {
    // Wait 1.2s for fresh sockets to finish opening before pushing local shared strokes + tombstones
    setTimeout(() => {
      if (state.view === 'drawing' && state.settings.gameMode === 'shared' && (engine.ops.length > 0 || engine.deletedOpIds.size > 0)) {
        roomSync.sendBlob('shared_ops', buildSharedOpsPayload(), null, { forceRelay: true });
      }
    }, 1200);
  }
  showToast('🔄 Переподключаем связь (P2P + Relay 443)...');
}

function addOrUpdatePlayer(p) {
  const idx = state.players.findIndex((x) => x.id === p.id);
  const entry = {
    id: p.id,
    name: String(p.name || 'Игрок').slice(0, 18),
    color: p.color || AVATAR_COLORS[0],
    isHost: !!p.isHost,
    lastSeen: Date.now(),
  };
  if (idx === -1) state.players.push(entry);
  else state.players[idx] = { ...state.players[idx], ...entry };
  syncExpectedPeers();
}

function buildPublicHostState() {
  // ZERO SPOILER GUARANTEE: hostSecretRound is NEVER included here!
  return {
    phase: state.view,
    players: state.players.map(({ id, name, color, isHost }) => ({ id, name, color, isHost })),
    settings: {
      gameMode: state.settings.gameMode,
      sharedSubMode: state.settings.sharedSubMode,
      colorMode: state.settings.colorMode,
      gridMode: state.settings.gridMode,
      difficulty: state.settings.difficulty,
      timerSec: state.settings.timerSec,
      hardcore: state.settings.hardcore,
      guessPhase: state.settings.guessPhase,
    },
    queueCount: state.queue.length,
    round: {
      id: state.round.id,
      stepIndex: state.round.stepIndex,
      steps: state.round.steps,
      difficulty: state.round.difficulty,
      source: state.round.source,
      leaderId: state.round.leaderId || null,
      stepStartedAt: state.round.stepStartedAt,
      readyIds: state.round.readyIds,
      guesses: state.round.guesses,
      votes: state.round.votes,
      scores: state.round.scores,
    },
  };
}

function broadcastHostState(bumpRev = true) {
  if (!state.connection.isHost || state.connection.mode !== 'online') return;
  roomSync.broadcastHostState(buildPublicHostState(), bumpRev);
}

function handleGuestActionAsHost(fromId, action, data) {
  const existing = state.players.find((p) => p.id === fromId);
  if (existing) existing.lastSeen = Date.now();

  if (action === 'hello' && data.player) {
    const isNew = !existing;
    addOrUpdatePlayer({ ...data.player, id: fromId, isHost: false });
    if (isNew) showToast(`${data.player.name} присоединился к комнате!`);
    if (state.view === 'lobby') lobbyUI.render();
    if (state.view === 'drawing') drawingUI.render();
    broadcastHostState();
    return;
  }

  if (action === 'sync_req') {
    let added = false;
    if (!existing && data?.player) {
      addOrUpdatePlayer({ ...data.player, id: fromId, isHost: false });
      showToast(`${data.player.name} присоединился к комнате!`);
      if (state.view === 'lobby') lobbyUI.render();
      if (state.view === 'drawing') drawingUI.render();
      added = true;
    }
    broadcastHostState(added);
    // Resend current Shared Canvas ops + tombstones if mid-drawing (forceRelay ensures LTE recovery!)
    if (state.view === 'drawing' && state.settings.gameMode === 'shared' && (engine.ops.length > 0 || engine.deletedOpIds.size > 0)) {
      roomSync.sendBlob('shared_ops', buildSharedOpsPayload(), fromId, { forceRelay: true });
    }
    // Resend Reveal & submissions if already in reveal
    if (state.view === 'reveal' && hostSecretRound) {
      roomSync.sendBlob('reveal', hostSecretRound, fromId, { forceRelay: true });
      for (const [key, sub] of Object.entries(state.round.submissions)) {
        roomSync.sendBlob('submission', { roundId: state.round.id, key, ...sub }, fromId, { forceRelay: true });
      }
    }
    return;
  }

  if (action === 'leave') {
    const removed = state.players.find((p) => p.id === fromId);
    state.players = state.players.filter((p) => p.id !== fromId);
    syncExpectedPeers();
    if (removed) showToast(`${removed.name} вышел из комнаты`);
    if (state.view === 'lobby') lobbyUI.render();
    if (state.view === 'drawing') {
      drawingUI.render();
      hostCheckAllReady();
    }
    broadcastHostState();
    return;
  }

  if (action === 'toggle_ready') {
    if (state.view !== 'drawing') return;
    if (data.stepIndex !== undefined && data.stepIndex !== state.round.stepIndex) return;
    togglePlayerReadyAsHost(fromId);
    return;
  }

  if (action === 'guess') {
    if (state.view !== 'guessing' || data.roundId !== state.round.id) return;
    recordGuessAsHost(fromId, data.text);
    return;
  }

  if (action === 'vote') {
    if (state.view !== 'reveal' || data.roundId !== state.round.id) return;
    recordVoteAsHost(fromId, data.category, data.targetId);
  }
}

function togglePlayerReadyAsHost(playerId) {
  const arr = state.round.readyIds;
  const idx = arr.indexOf(playerId);
  if (idx === -1) arr.push(playerId);
  else arr.splice(idx, 1);

  drawingUI.render();
  broadcastHostState();
  hostCheckAllReady();
}

function hostCheckAllReady() {
  if (!state.connection.isHost || state.view !== 'drawing') return;
  if (isLeaderRound()) return; // In Leader Mode, Leader decides when to advance/finish!
  const { settings, players, round } = state;

  if (settings.gameMode === 'shared' && settings.sharedSubMode === 'relay' && players.length > 1) {
    const activeDrawer = players[round.stepIndex % players.length];
    if (activeDrawer && round.readyIds.includes(activeDrawer.id)) {
      hostAdvanceStepOrFinish();
    }
    return;
  }

  const allDone = players.every((p) => round.readyIds.includes(p.id));
  if (allDone && players.length > 0) {
    hostAdvanceStepOrFinish();
  }
}

function hostStartNextRound() {
  if (!state.connection.isHost) return;

  // Pull next blind puzzle from queue, or pick automatically from built-in deck
  let nextPuzzle = state.queue.shift();
  if (!nextPuzzle) {
    let picked = pickRandomBuiltinPuzzles({
      count: 1,
      difficulty: state.settings.difficulty,
      excludeIds: state.usedBuiltinIds,
    });
    if (picked.length === 0) {
      state.usedBuiltinIds.clear();
      picked = pickRandomBuiltinPuzzles({ count: 1, difficulty: state.settings.difficulty });
    }
    nextPuzzle = picked[0];
    if (nextPuzzle?.builtinId) state.usedBuiltinIds.add(nextPuzzle.builtinId);
  }

  if (!nextPuzzle) {
    showToast('Не нашлось раунда для старта', true);
    return;
  }

  const roundId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;

  // Adapt step instructions cleanly for BW vs Color mode & keep pre-generated VoiceStudio audio privately on Host
  const isBw = state.settings.colorMode === 'bw';
  hostStepAudios = nextPuzzle.steps.map((s) => ({
    main: s.audio?.base64
      ? { base64: s.audio.base64, mime: s.audio.mime || 'audio/mpeg', text: s.audioText || (isBw && s.bwText ? s.bwText : s.text) }
      : null,
    parts: Array.isArray(s.partAudios) ? s.partAudios : null,
  }));
  remoteStepAudios = {};

  const preparedSteps = nextPuzzle.steps.map((s, i) => ({
    text: isBw && s.bwText ? s.bwText : s.text,
    colors: isBw ? [] : (s.colors || []),
    parts: isBw && s.bwParts ? s.bwParts : (s.parts || null),
    hasAudio: Boolean(hostStepAudios[i]?.main),
  }));

  // Keep secret image & title STRICTLY private on Host until Reveal!
  hostSecretRound = {
    roundId,
    title: nextPuzzle.title,
    imageData: nextPuzzle.imageData || null,
    imageUrl: nextPuzzle.imageUrl || null,
    source: nextPuzzle.source || 'builtin',
  };

  baseScoresBeforeRound = { ...state.round.scores };
  lastTimerExpiredStep = -1;

  state.round = {
    id: roundId,
    stepIndex: 0,
    steps: preparedSteps,
    difficulty: nextPuzzle.difficulty || 'medium',
    source: nextPuzzle.source || 'builtin',
    leaderId: null,
    stepStartedAt: Date.now(),
    readyIds: [],
    guesses: {},
    votes: {},
    scores: { ...baseScoresBeforeRound },
    revealed: null,
    submissions: {},
  };

  resetLeaderRuntime();
  engine.resetAll();
  cursorsLayer.clear();
  setView('drawing');
  drawingUI.onEnterRound();
  sfx.playStep();
  broadcastHostState();
}

function hostStartLeaderRound({ leaderId, refMode = 'builtin', imageData = null, title = '' } = {}) {
  if (!state.connection.isHost) return;
  const chosenLeaderId = leaderId || state.me.id;
  const roundId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;

  let secretRef = {
    roundId,
    title: title || 'Загадка ведущего',
    imageData: null,
    imageUrl: null,
    source: 'leader',
  };

  if (refMode === 'builtin') {
    let picked = pickRandomBuiltinPuzzles({
      count: 1,
      difficulty: state.settings.difficulty,
      excludeIds: state.usedBuiltinIds,
    });
    if (picked.length === 0) {
      state.usedBuiltinIds.clear();
      picked = pickRandomBuiltinPuzzles({ count: 1, difficulty: state.settings.difficulty });
    }
    const p = picked[0];
    if (p) {
      if (p.builtinId) state.usedBuiltinIds.add(p.builtinId);
      secretRef.title = p.title;
      secretRef.imageUrl = p.imageUrl;
    }
  } else if (refMode === 'upload' && imageData) {
    secretRef.imageData = imageData;
  }

  hostSecretRound = secretRef;
  hostStepAudios = [];
  remoteStepAudios = {};
  baseScoresBeforeRound = { ...state.round.scores };
  lastTimerExpiredStep = -1;

  const leaderObj = state.players.find((p) => p.id === chosenLeaderId);
  state.round = {
    id: roundId,
    stepIndex: 0,
    steps: [
      {
        text: `👑 Ведущий (${leaderObj?.name || 'Ведущий'}) объясняет, что рисовать — слушай и рисуй!`,
        colors: [],
        parts: null,
        hasAudio: false,
      },
    ],
    difficulty: state.settings.difficulty,
    source: 'leader',
    leaderId: chosenLeaderId,
    stepStartedAt: Date.now(),
    readyIds: [],
    guesses: {},
    votes: {},
    scores: { ...baseScoresBeforeRound },
    revealed: null,
    submissions: {},
  };

  resetLeaderRuntime();
  if (chosenLeaderId === state.me.id) {
    leaderLocalRef = { ...secretRef };
    renderLeaderDockUI();
  }

  engine.resetAll();
  cursorsLayer.clear();
  setView('drawing');
  drawingUI.onEnterRound();
  sfx.playStep();
  broadcastHostState();

  // If a Guest is chosen as Leader and we picked a built-in ref, send it privately ONLY to that Guest!
  if (chosenLeaderId !== state.me.id && state.connection.mode === 'online' && (secretRef.imageUrl || secretRef.imageData)) {
    roomSync.sendBlob('leader_secret_ref', secretRef, chosenLeaderId);
  }
}

function hostAdvanceStepOrFinish() {
  const total = state.round.steps.length;
  if (state.round.stepIndex + 1 < total) {
    state.round.stepIndex += 1;
    state.round.readyIds = [];
    state.round.stepStartedAt = Date.now();
    lastTimerExpiredStep = -1;
    sfx.playStep();
    drawingUI.render();
    broadcastHostState();
  } else {
    // Round drawing finished! Capture local drawing & transition to Guessing or Reveal
    captureAndSubmitMyDrawing();
    if (state.settings.guessPhase) {
      setView('guessing');
      const previewUrl = engine.exportImage(0.84);
      revealUI.renderGuessing(previewUrl);
      broadcastHostState();
    } else {
      hostEnterReveal();
    }
  }
}

function recordGuessAsHost(playerId, text) {
  state.round.guesses[playerId] = String(text || '').slice(0, 60);
  revealUI.renderGuessing();
  broadcastHostState();

  const guessers = isLeaderRound()
    ? state.players.filter((p) => p.id !== state.round.leaderId)
    : state.players;
  const allGuessed = guessers.length > 0 && guessers.every((p) => Boolean(state.round.guesses[p.id]));
  if (allGuessed) {
    setTimeout(() => {
      if (state.view === 'guessing') hostEnterReveal();
    }, 450);
  }
}

function hostEnterReveal() {
  if (!state.connection.isHost) return;
  const revImage = hostSecretRound?.imageData || hostSecretRound?.imageUrl || null;
  state.round.revealed = {
    title: hostSecretRound?.title || 'Секретная картинка',
    imageData: revImage,
    source: hostSecretRound?.source || 'builtin',
  };

  // Ensure Shared Canvas final snapshot is saved & shared with all guests
  if (state.settings.gameMode === 'shared' && !state.round.submissions.__shared__) {
    captureAndSubmitMyDrawing();
  }

  setView('reveal');
  sfx.playReveal();
  broadcastHostState();

  // NOW (and ONLY now!) broadcast the secret reveal image & title to everyone
  if (state.connection.mode === 'online' && hostSecretRound) {
    roomSync.sendBlob('reveal', {
      roundId: state.round.id,
      title: hostSecretRound.title,
      imageData: hostSecretRound.imageData,
      imageUrl: hostSecretRound.imageUrl,
      source: hostSecretRound.source,
    });
  }
}

function recordVoteAsHost(voterId, category, targetId) {
  if (voterId === targetId) return;
  if (!state.round.votes[voterId]) state.round.votes[voterId] = {};
  const prev = state.round.votes[voterId][category];
  state.round.votes[voterId][category] = prev === targetId ? null : targetId;

  // Recompute session scores cleanly from baseScoresBeforeRound + current round votes
  const updated = { ...baseScoresBeforeRound };
  state.players.forEach((p) => { if (updated[p.id] === undefined) updated[p.id] = 0; });
  Object.values(state.round.votes).forEach((v) => {
    if (v.similar) updated[v.similar] = (updated[v.similar] || 0) + 2;
    if (v.funny) updated[v.funny] = (updated[v.funny] || 0) + 1;
  });
  state.round.scores = updated;

  revealUI.renderReveal();
  broadcastHostState();
}

function hostReturnToLobby() {
  if (!state.connection.isHost) return;
  cursorsLayer.clear();
  setView('lobby');
  broadcastHostState();
}

// ---- Guest State Application ----

function applyHostStateAsGuest(snap) {
  const prevView = state.view;
  const prevRoundId = state.round.id;
  const prevStepIdx = state.round.stepIndex;

  state.players = snap.players || [];
  syncExpectedPeers();
  if (state.connection.mode === 'online' && !state.players.some((p) => p.id === state.me.id)) {
    roomSync.sendGuestAction('hello', { player: state.me });
  }
  Object.assign(state.settings, snap.settings || {});

  const incomingRound = snap.round || {};
  const isNewRound = incomingRound.id && incomingRound.id !== prevRoundId;

  // Preserve locally-received revealed image & submissions for the same round
  const keepRevealed = isNewRound ? null : state.round.revealed;
  const keepSubmissions = isNewRound ? {} : state.round.submissions;

  state.round = {
    ...state.round,
    ...incomingRound,
    revealed: keepRevealed,
    submissions: keepSubmissions,
  };

  const targetPhase = snap.phase || 'lobby';

  if (isNewRound && targetPhase === 'drawing') {
    remoteStepAudios = {};
    resetLeaderRuntime();
    engine.resetAll();
    cursorsLayer.clear();
    setView('drawing');
    drawingUI.onEnterRound();
    if (isMeLeader()) renderLeaderDockUI();
    sfx.playStep();
    return;
  }

  if (targetPhase === 'drawing') {
    if (prevView !== 'drawing') {
      setView('drawing');
      drawingUI.onEnterRound();
    } else {
      if (incomingRound.stepIndex !== prevStepIdx) sfx.playStep();
      drawingUI.render();
    }
    return;
  }

  if (targetPhase === 'guessing') {
    if (prevView === 'drawing') {
      captureAndSubmitMyDrawing();
    }
    const previewUrl = engine.exportImage(0.84);
    setView('guessing');
    revealUI.renderGuessing(previewUrl);
    return;
  }

  if (targetPhase === 'reveal') {
    if (prevView === 'drawing') {
      captureAndSubmitMyDrawing();
    }
    if (prevView !== 'reveal') sfx.playReveal();
    setView('reveal');
    if (!state.round.revealed && state.connection.mode === 'online') {
      const waitRoundId = state.round.id;
      setTimeout(() => {
        if (state.view === 'reveal' && state.round.id === waitRoundId && !state.round.revealed) {
          roomSync.sendGuestAction('sync_req', { player: state.me });
        }
      }, 2500);
    }
    return;
  }

  setView('lobby');
}

// ---- Drawing Submissions & Blob Handling ----

function captureAndSubmitMyDrawing() {
  // If I am the Leader in Leader Mode, submit ONLY my personal drawing (if I drew one), NEVER the hints canvas!
  if (isMeLeader()) {
    if (leaderCanvasMode === 'personal') leaderPersonalOps = [...engine.ops];
    if (leaderPersonalOps.length === 0) return;
    const personalImg = renderOpsToDataUrl(leaderPersonalOps);
    const key = state.me.id;
    state.round.submissions[key] = { imageData: personalImg, ops: leaderPersonalOps };
    if (state.connection.mode === 'online') {
      roomSync.sendBlob('submission', { roundId: state.round.id, key, imageData: personalImg, ops: leaderPersonalOps });
    }
    return;
  }

  const imageData = engine.exportImage(0.82);
  const ops = engine.getCompactOps();

  if (state.settings.gameMode === 'shared') {
    const key = '__shared__';
    state.round.submissions[key] = { imageData, ops };
    if (state.connection.mode === 'online') {
      // In Shared Canvas + Leader Mode (where Host is Leader), any non-leader sends the shared canvas!
      if (state.connection.isHost || (isLeaderRound() && state.round.leaderId === state.players.find((p) => p.isHost)?.id)) {
        roomSync.sendBlob('submission', { roundId: state.round.id, key, imageData, ops });
      }
    }
  } else {
    const key = state.me.id;
    state.round.submissions[key] = { imageData, ops };
    if (state.connection.mode === 'online') {
      roomSync.sendBlob('submission', { roundId: state.round.id, key, imageData, ops });
    }
  }
}

function handleIncomingBlob(fromId, kind, payload) {
  if (!payload) return;

  if (kind === 'shared_ops' && payload.roundId === state.round.id && state.settings.gameMode === 'shared') {
    engine.mergeRemoteOps(payload.ops || [], payload.deletedIds || []);
    return;
  }

  if (kind === 'submission' && payload.roundId === state.round.id) {
    const key = payload.key || fromId;
    state.round.submissions[key] = {
      imageData: payload.imageData,
      ops: payload.ops || [],
    };
    if (state.view === 'reveal') revealUI.renderReveal();
    return;
  }

  if (kind === 'reveal' && payload.roundId === state.round.id) {
    state.round.revealed = {
      title: payload.title || 'Секретная картинка',
      imageData: payload.imageData || payload.imageUrl || null,
      source: payload.source || 'builtin',
    };
    if (state.view === 'reveal') revealUI.renderReveal();
    return;
  }

  if (kind === 'tts_audio' && payload.roundId === state.round.id && state.view === 'drawing') {
    const myStepText = drawingUI.getMyCurrentInstructionText();
    if (!payload.text || payload.text === myStepText) {
      remoteStepAudios[payload.stepIndex ?? state.round.stepIndex] = {
        base64: payload.base64,
        mime: payload.mime,
        text: payload.text,
      };
      if (state.settings.ttsEnabled) {
        tts.playAudioData({ base64: payload.base64, mime: payload.mime });
      }
    }
    return;
  }

  if (kind === 'leader_secret_ref' && payload.roundId === state.round.id && isMeLeader()) {
    leaderLocalRef = payload;
    renderLeaderDockUI();
    return;
  }

  if (kind === 'leader_reveal_handoff' && payload.roundId === state.round.id && state.connection.isHost) {
    hostSecretRound = payload;
    return;
  }

  if (kind === 'peek_snap' && payload.roundId === state.round.id && isMeLeader()) {
    peekSnapshots[fromId] = {
      imageData: payload.imageData,
      strokeCount: payload.strokeCount || 0,
      ts: Date.now(),
    };
    renderLeaderPeekGrid();
  }
}

// ---- Live Leader Mode Engine Helpers ----

function renderOpsToDataUrl(opsList) {
  const c = document.createElement('canvas');
  c.width = CANVAS_W;
  c.height = CANVAS_H;
  const ctx = c.getContext('2d');
  const scratch = document.createElement('canvas');
  scratch.width = CANVAS_W;
  scratch.height = CANVAS_H;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  for (const op of opsList) renderOp(ctx, op, scratch);
  return c.toDataURL('image/jpeg', 0.82);
}

function resetLeaderRuntime() {
  leaderCanvasMode = 'hint';
  leaderHintVisible = true;
  leaderHintOps = [];
  leaderPersonalOps = [];
  leaderLocalRef = null;
  remoteHintOps = [];
  remoteHintLive.clear();
  peekSnapshots = {};
  if (hintFlashTimer) { clearTimeout(hintFlashTimer); hintFlashTimer = null; }
  setPeekStreaming(false, null);
  clearHintCanvasEl();
  $('hint-indicator-pill')?.classList.add('hidden');
  $('hint-canvas')?.classList.add('hint-hidden');
}

function clearHintCanvasEl() {
  const hc = $('hint-canvas');
  if (!hc) return;
  hc.width = CANVAS_W;
  hc.height = CANVAS_H;
  hc.getContext('2d').clearRect(0, 0, CANVAS_W, CANVAS_H);
}

function redrawHintLayer() {
  const hc = $('hint-canvas');
  if (!hc) return;
  if (hc.width !== CANVAS_W || hc.height !== CANVAS_H) {
    hc.width = CANVAS_W;
    hc.height = CANVAS_H;
  }
  const ctx = hc.getContext('2d');
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  const scratch = document.createElement('canvas');
  scratch.width = CANVAS_W;
  scratch.height = CANVAS_H;

  for (const op of remoteHintOps) renderOp(ctx, op, scratch);
  for (const live of remoteHintLive.values()) renderOp(ctx, live, scratch);

  const hasContent = remoteHintOps.length > 0 || remoteHintLive.size > 0;
  if (hasContent && leaderHintVisible) {
    hc.classList.remove('hint-hidden');
    $('hint-indicator-pill')?.classList.remove('hidden');
  } else {
    hc.classList.add('hint-hidden');
    $('hint-indicator-pill')?.classList.add('hidden');
  }
}

function applyRemoteHintVisibility(visible, flashMs = 0) {
  if (hintFlashTimer) { clearTimeout(hintFlashTimer); hintFlashTimer = null; }
  leaderHintVisible = !!visible;
  redrawHintLayer();
  if (flashMs > 0) {
    leaderHintVisible = true;
    redrawHintLayer();
    hintFlashTimer = setTimeout(() => {
      hintFlashTimer = null;
      leaderHintVisible = false;
      redrawHintLayer();
    }, flashMs);
  }
}

function renderLeaderDockUI() {
  if (!isMeLeader()) return;
  $('leader-canvas-mode-seg')?.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.lmode === leaderCanvasMode);
  });
  const toggleBtn = $('btn-leader-toggle-hint');
  if (toggleBtn) toggleBtn.textContent = leaderHintVisible ? '👁️ Подсказка: ВКЛ' : '🙈 Подсказка: СКРЫТА';

  const img = $('leader-ref-img');
  const ph = $('leader-ref-placeholder');
  const titleEl = $('leader-ref-title-label');
  const refSrc = leaderLocalRef?.imageData || leaderLocalRef?.imageUrl || null;
  if (refSrc) {
    img.src = refSrc;
    img.classList.remove('hidden');
    ph.classList.add('hidden');
  } else {
    img.classList.add('hidden');
    ph.classList.remove('hidden');
  }
  if (titleEl) titleEl.textContent = leaderLocalRef?.title || 'Загадка ведущего (без фото)';
}

function setLeaderCanvasMode(mode) {
  if (!isMeLeader() || mode === leaderCanvasMode) return;
  if (leaderCanvasMode === 'hint') {
    leaderHintOps = [...engine.ops];
  } else {
    leaderPersonalOps = [...engine.ops];
  }
  leaderCanvasMode = mode;
  engine.replaceAllOps(mode === 'hint' ? leaderHintOps : leaderPersonalOps);
  renderLeaderDockUI();
  showToast(
    mode === 'hint'
      ? '💡 Режим подсказок: всё, что ты рисуешь, видно игрокам полупрозрачно поверх их холста!'
      : '✏️ Личный холст: рисуй для себя (игроки не видят до финала)'
  );
}

function toggleLeaderHintVis() {
  if (!isMeLeader()) return;
  leaderHintVisible = !leaderHintVisible;
  renderLeaderDockUI();
  if (state.connection.mode === 'online') {
    roomSync.sendLeaderHintVis(leaderHintVisible, 0);
  }
  showToast(leaderHintVisible ? '👁️ Подсказка показана игрокам' : '🙈 Подсказка скрыта у игроков');
}

function flashLeaderHint() {
  if (!isMeLeader()) return;
  leaderHintVisible = false;
  renderLeaderDockUI();
  if (state.connection.mode === 'online') {
    roomSync.sendLeaderHintVis(true, 4000);
  }
  showToast('✨ Подсказка мигнула игрокам на 4 секунды!');
}

function clearLeaderHint() {
  if (!isMeLeader()) return;
  leaderHintOps = [];
  if (leaderCanvasMode === 'hint') engine.resetAll();
  if (state.connection.mode === 'online') roomSync.sendLeaderHintClear();
  showToast('🧹 Подсказка стёрта у всех игроков');
}

function openLeaderPeekModal() {
  if (!isMeLeader()) return;
  $('modal-leader-peek')?.classList.remove('hidden');
  renderLeaderPeekGrid();
  if (state.connection.mode === 'online') {
    roomSync.sendLeaderPeek(true);
  }
}

function closeLeaderPeekStreaming() {
  if (state.connection.mode === 'online' && isMeLeader()) {
    roomSync.sendLeaderPeek(false);
  }
}

function setPeekStreaming(active, requesterId) {
  if (peekStreamTimer) { clearInterval(peekStreamTimer); peekStreamTimer = null; }
  peekRequesterId = active ? requesterId : null;
  if (!active || state.view !== 'drawing' || isMeLeader()) return;

  const pushNow = () => {
    if (state.view !== 'drawing' || !peekRequesterId || state.connection.mode !== 'online') return;
    roomSync.sendBlob(
      'peek_snap',
      { roundId: state.round.id, imageData: engine.exportPreview(360, 0.62), strokeCount: engine.ops.length },
      peekRequesterId
    );
  };
  pushNow();
  peekStreamTimer = setInterval(pushNow, 1200);
}

function renderLeaderPeekGrid() {
  const grid = $('leader-peek-grid');
  if (!grid) return;
  const drawers = state.players.filter((p) => p.id !== state.round.leaderId);
  if (drawers.length === 0) {
    grid.innerHTML = '<div style="color:var(--text-muted);font-size:14px">В комнате пока нет других рисующих игроков — пригласи друзей по ссылке!</div>';
    return;
  }
  grid.innerHTML = drawers.map((p) => {
    const snap = peekSnapshots[p.id];
    return `
      <div class="peek-card">
        <div class="peek-card-canvas">
          ${snap?.imageData ? `<img src="${snap.imageData}" alt="${escapeHtml(p.name)}" />` : '<span>⏳ Ждём штрихов...</span>'}
        </div>
        <div class="peek-card-foot">
          <span style="display:flex;align-items:center;gap:7px">
            <i style="width:10px;height:10px;border-radius:50%;background:${p.color};display:inline-block"></i>
            ${escapeHtml(p.name)}
          </span>
          <span class="pill" style="padding:2px 8px;font-size:11.5px">${snap ? `${snap.strokeCount} штр.` : '...'}</span>
        </div>
      </div>
    `;
  }).join('');
}

function openLeaderRefModal() {
  const src = leaderLocalRef?.imageData || leaderLocalRef?.imageUrl;
  if (!src) return;
  $('leader-ref-modal-title').textContent = `👑 ${leaderLocalRef?.title || 'Секретная картинка'} (только для тебя)`;
  $('leader-ref-modal-img').src = src;
  $('modal-leader-ref')?.classList.remove('hidden');
}

async function leaderPickLocalFile(file) {
  if (!isMeLeader()) return;
  try {
    const dataUrl = await compressUploadedFileTo43(file);
    const title = prompt('Название-разгадка (увидят в финале):', file.name.replace(/\.[^.]+$/, '')) || 'Загадка ведущего';
    leaderLocalRef = { roundId: state.round.id, title, imageData: dataUrl, imageUrl: null, source: 'leader' };
    if (state.connection.isHost) hostSecretRound = leaderLocalRef;
    renderLeaderDockUI();
    showToast('Фото ведущего обновлено! 🔒 Игроки увидят его только в финале.');
  } catch {
    showToast('Не удалось загрузить это изображение', true);
  }
}

function leaderPickRandomBuiltin() {
  if (!isMeLeader()) return;
  let picked = pickRandomBuiltinPuzzles({ count: 1, excludeIds: state.usedBuiltinIds });
  if (!picked.length) {
    state.usedBuiltinIds.clear();
    picked = pickRandomBuiltinPuzzles({ count: 1 });
  }
  const p = picked[0];
  if (!p) return;
  if (p.builtinId) state.usedBuiltinIds.add(p.builtinId);
  leaderLocalRef = { roundId: state.round.id, title: p.title, imageData: null, imageUrl: p.imageUrl, source: 'leader' };
  if (state.connection.isHost) hostSecretRound = leaderLocalRef;
  renderLeaderDockUI();
  showToast('🎲 Выпала новая секретная картинка (видишь только ты)!');
}

function sendLeaderStepText(text) {
  if (!isMeLeader()) return;
  if (state.connection.isHost) {
    applyLeaderStepAsHost(text);
  } else {
    roomSync.sendLeaderAction('step_text', { roundId: state.round.id, text });
  }
}

function applyLeaderStepAsHost(text) {
  state.round.steps.push({ text: String(text).slice(0, 260), colors: [], parts: null, hasAudio: false });
  state.round.stepIndex = state.round.steps.length - 1;
  state.round.readyIds = [];
  sfx.playStep();
  drawingUI.render();
  broadcastHostState();
}

function triggerLeaderFinishRound() {
  if (!isMeLeader()) return;
  closeLeaderPeekStreaming();
  if (state.connection.isHost) {
    if (leaderLocalRef) hostSecretRound = { ...leaderLocalRef, roundId: state.round.id };
    hostFinishLeaderRound();
  } else {
    if (leaderLocalRef && state.connection.mode === 'online') {
      roomSync.sendBlob('leader_reveal_handoff', { ...leaderLocalRef, roundId: state.round.id });
    }
    roomSync.sendLeaderAction('finish_round', { roundId: state.round.id });
  }
}

function hostFinishLeaderRound() {
  if (!state.connection.isHost) return;
  captureAndSubmitMyDrawing();
  if (state.settings.guessPhase) {
    setView('guessing');
    const previewUrl = engine.exportImage(0.84);
    revealUI.renderGuessing(previewUrl);
    broadcastHostState();
  } else {
    hostEnterReveal();
  }
}

function handleLeaderAction(fromId, action, data) {
  if (!state.connection.isHost) return;
  if (!isLeaderRound() || fromId !== state.round.leaderId) return;
  if (data.roundId && data.roundId !== state.round.id) return;

  if (action === 'step_text' && data.text) {
    applyLeaderStepAsHost(data.text);
  } else if (action === 'finish_round') {
    setTimeout(() => hostFinishLeaderRound(), 250);
  }
}

// ---- Home Screen & Global Event Wiring ----

function initHomeUI() {
  const nameInput = $('input-player-name');
  const preview = $('home-avatar-preview');
  const dotsWrap = $('home-avatar-colors');

  const syncProfilePreview = () => {
    preview.style.background = state.me.color;
    preview.textContent = (state.me.name || '?')[0].toUpperCase();
  };

  nameInput.value = state.me.name;
  syncProfilePreview();

  nameInput.addEventListener('input', () => {
    state.me.name = nameInput.value.trim() || 'Игрок';
    saveProfile({ name: state.me.name });
    syncProfilePreview();
  });

  dotsWrap.innerHTML = AVATAR_COLORS.map((c) =>
    `<button class="avatar-dot ${c === state.me.color ? 'active' : ''}" data-acolor="${c}" style="background:${c}" title="${c}"></button>`
  ).join('');

  dotsWrap.addEventListener('click', (e) => {
    const btn = e.target.closest('.avatar-dot');
    if (!btn) return;
    state.me.color = btn.dataset.acolor;
    saveProfile({ color: state.me.color });
    dotsWrap.querySelectorAll('.avatar-dot').forEach((d) => d.classList.toggle('active', d === btn));
    syncProfilePreview();
  });

  // Create Online Room
  $('btn-create-online').addEventListener('click', async () => {
    const btn = $('btn-create-online');
    btn.disabled = true;
    btn.textContent = 'Подключаемся...';
    try {
      state.connection.mode = 'online';
      state.connection.isHost = true;
      state.players = [{ ...state.me, isHost: true, lastSeen: Date.now() }];
      syncExpectedPeers();
      state.round.scores = {};

      const code = await roomSync.createRoom(state.me);
      state.connection.roomCode = code;
      location.hash = `room=${code}`;
      setView('lobby');
      broadcastHostState();
      showToast(`Комната ${code} создана! Отправь код или ссылку друзьям.`);
    } catch (err) {
      roomSync.disconnect();
      state.connection.mode = 'offline';
      state.connection.isHost = true;
      state.connection.roomCode = null;
      state.players = [];
      showToast(`Не удалось подключиться: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Создать комнату';
    }
  });

  // Join Online Room
  const doJoin = async () => {
    const code = normalizeRoomCode($('input-join-code').value);
    if (code.length < 4) {
      showToast('Введи 6-значный код комнаты', true);
      return;
    }
    const btn = $('btn-join-online');
    btn.disabled = true;
    btn.textContent = 'Вход...';
    try {
      // Set guest mode BEFORE awaiting joinRoom so fast Host state replies are NEVER ignored or clobbered!
      state.connection.mode = 'online';
      state.connection.isHost = false;
      state.connection.roomCode = code;
      state.players = [{ ...state.me, isHost: false, lastSeen: Date.now() }];
      syncExpectedPeers();

      await roomSync.joinRoom(code, state.me);
      location.hash = `room=${code}`;
      if (state.view === 'home') setView('lobby');
      showToast(`Подключились к комнате ${code}!`);
    } catch (err) {
      roomSync.disconnect();
      state.connection.mode = 'offline';
      state.connection.isHost = true;
      state.connection.roomCode = null;
      state.players = [];
      showToast(`Ошибка входа: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Войти';
    }
  };

  $('btn-join-online').addEventListener('click', doJoin);
  $('input-join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });

  // Solo / Local Mode
  $('btn-start-solo').addEventListener('click', () => {
    roomSync.disconnect();
    state.connection.mode = 'offline';
    state.connection.status = 'offline';
    state.connection.isHost = true;
    state.connection.roomCode = null;
    state.players = [{ ...state.me, isHost: true, lastSeen: Date.now() }];
    state.round.scores = {};
    if (location.hash) history.replaceState(null, '', location.pathname);
    setView('lobby');
  });

  // Topbar Controls
  $('btn-theme-toggle').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  $('btn-sound-toggle').addEventListener('click', () => {
    state.settings.soundEnabled = !state.settings.soundEnabled;
    sfx.enabled = state.settings.soundEnabled;
    $('btn-sound-toggle').textContent = state.settings.soundEnabled ? '🔊' : '🔇';
  });

  $('topbar-room-pill').addEventListener('click', async () => {
    if (!state.connection.roomCode) return;
    try { await navigator.clipboard.writeText(state.connection.roomCode); } catch {}
    showToast(`Код ${state.connection.roomCode} скопирован!`);
  });

  $('btn-reconnect-room')?.addEventListener('click', triggerManualReconnect);

  const leaveSession = () => {
    if (state.view === 'drawing' && !confirm('Выйти из текущей комнаты?')) return;
    roomSync.leaveAndDisconnect();
    state.connection.mode = 'offline';
    state.connection.status = 'offline';
    state.connection.roomCode = null;
    state.connection.isHost = true;
    state.players = [];
    if (location.hash) history.replaceState(null, '', location.pathname);
    setView('home');
  };

  $('btn-leave-room').addEventListener('click', leaveSession);
  $('brand-home-btn').addEventListener('click', () => {
    if (state.view !== 'home') leaveSession();
  });

  // Auto-fill join code from invite link (#room=E7K4M9) on load and on hashchange
  const applyInviteHash = () => {
    const hashMatch = location.hash.match(/room=([A-Z0-9]{4,10})/i);
    if (hashMatch && state.view === 'home') {
      $('input-join-code').value = hashMatch[1].toUpperCase();
      showToast(`Код комнаты ${hashMatch[1].toUpperCase()} подставлен! Проверь имя и нажми «Войти».`);
    }
  };
  applyInviteHash();
  window.addEventListener('hashchange', applyInviteHash);
}

// Host stale-player cleanup watchdog (keeps game moving smoothly if someone closes browser)
setInterval(() => {
  if (!state.connection.isHost || state.connection.mode !== 'online') return;
  const now = Date.now();
  const before = state.players.length;
  state.players = state.players.filter((p) => p.isHost || (now - (p.lastSeen || now)) < 65000);
  if (state.players.length !== before) {
    syncExpectedPeers();
    if (state.view === 'lobby') lobbyUI.render();
    if (state.view === 'drawing') {
      drawingUI.render();
      hostCheckAllReady();
    }
    broadcastHostState();
  }
}, 6000);

// ---- Instant Pre-Generated VoiceStudio Playback + P2P Step Audio Relay ----

async function playCurrentStepAudio(manualClick = false) {
  const idx = state.round.stepIndex;
  const myText = drawingUI.getMyCurrentInstructionText();
  if (!myText) return;

  const isSharedSplit =
    state.settings.gameMode === 'shared' &&
    state.settings.sharedSubMode === 'split' &&
    state.players.length > 1;

  // 1. Host (or offline): play pre-generated VoiceStudio audio INSTANTLY (0ms!)
  if (state.connection.isHost) {
    const entry = hostStepAudios[idx];
    const myIdx = Math.max(0, state.players.findIndex((p) => p.id === state.me.id));
    const localAudio = isSharedSplit && entry?.parts?.[myIdx]
      ? entry.parts[myIdx]
      : entry?.main || null;

    if (localAudio?.base64) {
      tts.playAudioData(localAudio);
      // Stream ready audio immediately to all connected guests over WebRTC P2P!
      if (state.connection.mode === 'online' && tts.config.vsShareWithRoom) {
        if (isSharedSplit && entry?.parts?.length) {
          entry.parts.forEach((pa) => {
            if (pa?.base64) {
              roomSync.sendBlob('tts_audio', {
                roundId: state.round.id,
                stepIndex: idx,
                text: pa.text,
                mime: pa.mime,
                base64: pa.base64,
              });
            }
          });
        } else if (!isSharedSplit) {
          roomSync.sendBlob('tts_audio', {
            roundId: state.round.id,
            stepIndex: idx,
            text: myText,
            mime: localAudio.mime,
            base64: localAudio.base64,
          });
        }
      }
      return;
    }

    // Round was added WITHOUT pre-generated audio: stay silent automatically; on manual click try on-demand VoiceStudio
    if (manualClick) {
      try {
        showToast('⏳ Озвучиваем шаг в VoiceStudio...');
        const generated = await tts.speakOnDemand(myText);
        if (generated) {
          if (!hostStepAudios[idx]) hostStepAudios[idx] = { main: null, parts: null };
          hostStepAudios[idx].main = { ...generated, text: myText };
          if (state.connection.mode === 'online' && tts.config.vsShareWithRoom && !isSharedSplit) {
            roomSync.sendBlob('tts_audio', {
              roundId: state.round.id,
              stepIndex: idx,
              text: myText,
              mime: generated.mime,
              base64: generated.base64,
            });
          }
        }
      } catch {
        showToast('Раунд без озвучки. Подключи VoiceStudio и озвучь пак заранее в лобби!', true);
      }
    }
    return;
  }

  // 2. Guest: replay cached Host audio if already arrived
  const cachedRemote = remoteStepAudios[idx];
  if (cachedRemote?.base64) {
    tts.playAudioData(cachedRemote);
  } else if (manualClick) {
    showToast('Озвучку для раунда подготавливает хост в VoiceStudio');
  }
}

// ---- VoiceStudio Modal Wiring (VoiceStudio ONLY) ----

function updateTtsSummaryBadge() {
  const sum = $('lobby-tts-summary');
  if (!sum) return;
  const cfg = tts.config;
  const label = cfg.vsVoice
    ? `Голос: ${cfg.vsVoice}`
    : 'VoiceStudio не выбран';
  sum.innerHTML = `${label} • <button type="button" class="btn btn-ghost btn-sm" id="btn-open-tts-modal" style="height:24px;padding:0 8px;color:var(--accent)">Настроить</button>`;
  $('btn-open-tts-modal')?.addEventListener('click', openTtsModal);
}

function renderTtsModalUI() {
  const cfg = tts.config;
  $('input-vs-url').value = cfg.vsUrl || 'http://127.0.0.1:3900';
  $('input-vs-model').value = cfg.vsModel || 'omnivoice';
  $('input-vs-custom-voice').value = cfg.vsVoice || '';
  $('input-vs-apikey').value = cfg.vsApiKey || '';
  $('toggle-vs-share').checked = cfg.vsShareWithRoom !== false;

  const pct = Math.round((cfg.rate || 1) * 100);
  $('slider-tts-rate').value = String(pct);
  $('tts-rate-val').textContent = `${(cfg.rate || 1).toFixed(2).replace(/0$/, '')}×`;

  const vsSel = $('select-vs-voice');
  if (tts.vsVoices.length > 0) {
    vsSel.innerHTML = tts.vsVoices.map((v) => {
      const star = v.isCustom ? '⭐ ' : '';
      const lang = v.language ? ` [${v.language}]` : '';
      const sel = v.id === cfg.vsVoice || v.name === cfg.vsVoice ? 'selected' : '';
      return `<option value="${v.id.replace(/"/g, '&quot;')}" ${sel}>${star}${v.name}${lang}</option>`;
    }).join('');
  }

  updateTtsSummaryBadge();
}

function openTtsModal() {
  renderTtsModalUI();
  $('modal-tts')?.classList.remove('hidden');
}

function initTtsControls() {
  $('input-vs-url')?.addEventListener('change', (e) => {
    tts.updateConfig({ vsUrl: e.target.value });
  });
  $('input-vs-model')?.addEventListener('change', (e) => {
    tts.updateConfig({ vsModel: e.target.value.trim() || 'omnivoice' });
  });
  $('input-vs-apikey')?.addEventListener('change', (e) => {
    tts.updateConfig({ vsApiKey: e.target.value.trim() });
  });
  $('toggle-vs-share')?.addEventListener('change', (e) => {
    tts.updateConfig({ vsShareWithRoom: e.target.checked });
  });

  $('select-vs-voice')?.addEventListener('change', (e) => {
    if (!e.target.value) return;
    tts.updateConfig({ vsVoice: e.target.value });
    $('input-vs-custom-voice').value = e.target.value;
    updateTtsSummaryBadge();
  });
  $('input-vs-custom-voice')?.addEventListener('change', (e) => {
    tts.updateConfig({ vsVoice: e.target.value.trim() });
    updateTtsSummaryBadge();
  });

  $('slider-tts-rate')?.addEventListener('input', (e) => {
    const rate = Number(e.target.value) / 100;
    tts.updateConfig({ rate });
    $('tts-rate-val').textContent = `${rate.toFixed(2).replace(/0$/, '')}×`;
  });

  $('btn-vs-connect')?.addEventListener('click', async () => {
    tts.updateConfig({
      vsUrl: $('input-vs-url').value,
      vsModel: $('input-vs-model').value.trim() || 'omnivoice',
      vsApiKey: $('input-vs-apikey').value.trim(),
    });
    const btn = $('btn-vs-connect');
    const st = $('vs-connect-status');
    btn.disabled = true;
    st.textContent = '⏳ Подключаемся к VoiceStudio...';
    try {
      const { voices, models } = await tts.connectVoiceStudio();
      const modelNote = models.length ? ` • модели: ${models.slice(0, 3).join(', ')}` : '';
      st.textContent = `✅ Подключено! Голосов: ${voices.length}${modelNote}`;
      renderTtsModalUI();
      showToast(`VoiceStudio подключён! Найдено голосов: ${voices.length}`);
    } catch (err) {
      st.textContent = `❌ ${err.message}`;
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-tts-test')?.addEventListener('click', async () => {
    tts.updateConfig({
      vsUrl: $('input-vs-url').value,
      vsModel: $('input-vs-model').value.trim() || 'omnivoice',
      vsVoice: $('input-vs-custom-voice').value.trim() || $('select-vs-voice').value,
      vsApiKey: $('input-vs-apikey').value.trim(),
    });
    const btn = $('btn-tts-test');
    btn.disabled = true;
    btn.textContent = '⏳ Генерируем...';
    try {
      await tts.speakOnDemand('Привет! Примерно по центру нарисуй большой весёлый круг и два треугольника сверху.');
    } catch (err) {
      showToast(err.message || 'Не удалось озвучить через VoiceStudio', true);
    } finally {
      btn.disabled = false;
      btn.textContent = '▶ Проверить голос';
    }
  });

  updateTtsSummaryBadge();
}

// Boot!
applyTheme(state.theme);
initHomeUI();
initTtsControls();
setView('home');
