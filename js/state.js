/**
 * Central state & persistence helper for «Слепошарики».
 */

export const AVATAR_COLORS = [
  '#4f63ff', '#e5484d', '#16a36b', '#f59e0b',
  '#8b5cf6', '#ec4899', '#0ea5e9', '#14b8a6',
];

export const ARTIST_PALETTE_COLOR = [
  '#181c24', '#4b5563', '#9ca3af', '#ffffff', '#e63946', '#f97316',
  '#f59e0b', '#facc15', '#84cc16', '#22c55e', '#14b8a6', '#06b6d4',
  '#3b82f6', '#4f46e5', '#8b5cf6', '#ec4899', '#92400e', '#d97706',
  '#fda4af', '#fed7aa', '#fde68a', '#bbf7d0', '#bae6fd', '#ddd6fe',
];

export const ARTIST_PALETTE_BW = [
  '#111318', '#333845', '#5c6475', '#8f98aa', '#c6cddb', '#ffffff',
];

function getOrCreateClientId() {
  let id = sessionStorage.getItem('slepo_client_id');
  if (!id) {
    id = 'p_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    sessionStorage.setItem('slepo_client_id', id);
  }
  return id;
}

export function loadSavedProfile() {
  const savedName = localStorage.getItem('slepo_name') || '';
  const savedColor = localStorage.getItem('slepo_color') || AVATAR_COLORS[(Math.random() * AVATAR_COLORS.length) | 0];
  const savedTheme = localStorage.getItem('slepo_theme') ||
    (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  return {
    id: getOrCreateClientId(),
    name: savedName || `Игрок ${Math.floor(10 + Math.random() * 89)}`,
    color: savedColor,
    theme: savedTheme,
  };
}

export function saveProfile({ name, color, theme }) {
  if (name !== undefined) localStorage.setItem('slepo_name', name);
  if (color !== undefined) localStorage.setItem('slepo_color', color);
  if (theme !== undefined) localStorage.setItem('slepo_theme', theme);
}

export function createInitialState() {
  const profile = loadSavedProfile();
  return {
    view: 'home', // home | lobby | drawing | guessing | reveal
    theme: profile.theme,
    me: {
      id: profile.id,
      name: profile.name,
      color: profile.color,
    },
    connection: {
      mode: 'offline', // offline | online
      status: 'offline', // offline | connecting | connected | reconnecting
      brokerName: '',
      roomCode: null,
      isHost: true,
    },
    players: [], // [{ id, name, color, isHost, lastSeen, online }]
    settings: {
      gameMode: 'individual', // individual | shared
      sharedSubMode: 'all', // all | relay | split
      colorMode: 'color', // color | bw
      gridMode: 'none', // none | 3x3 | 4x4 | center
      difficulty: 'medium', // easy | medium | hard
      timerSec: 45, // 0 | 30 | 45 | 60 | 90
      hardcore: false, // disable eraser & undo
      guessPhase: true, // guess before reveal
      ttsEnabled: true,
      soundEnabled: true,
    },
    // Host-only secret queue of upcoming blind rounds (never exposed before reveal!)
    queue: [],
    pendingPdfPack: null, // { packId, gridMode, photos: [{photoIndex, cleanDataUrl, fallbackTitle}] }
    usedBuiltinIds: new Set(),

    // Active round state (synced from Host — NO secret image/title until reveal!)
    round: {
      id: null,
      stepIndex: 0,
      steps: [], // [{ text, colors, parts }]
      difficulty: 'medium',
      source: 'builtin',
      stepStartedAt: 0,
      readyIds: [],
      guesses: {}, // playerId -> string
      votes: {}, // voterId -> { similar: targetId, funny: targetId }
      scores: {}, // playerId -> number
      revealed: null, // { title, imageData, source } (populated ONLY in reveal phase!)
      submissions: {}, // playerId -> { imageData, ops }
    },
  };
}
