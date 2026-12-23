/**
 * VoiceStudio-only Narrator & Pack Pre-Generator for «Слепошарики».
 * - Connects to local VoiceStudio (voicestudio.sh / OmniVoice Studio, OpenAI-compatible API).
 * - Pre-generates all step audios upfront when adding rounds/packs (0ms playback delay in-game!).
 * - Supports instant P2P audio broadcast from Host to all connected players.
 * - Cleanly supports silent / unvoiced rounds whenever desired.
 */

const STORAGE_KEY = 'slepo_voicestudio_cfg_v2';

function loadConfig() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return {
      vsUrl: String(raw.vsUrl || 'http://127.0.0.1:3900').replace(/\/+$/, ''),
      vsModel: String(raw.vsModel || 'omnivoice'),
      vsVoice: String(raw.vsVoice || ''),
      vsApiKey: String(raw.vsApiKey || ''),
      vsShareWithRoom: raw.vsShareWithRoom !== false,
      autoPregenOnAdd: raw.autoPregenOnAdd === true,
      rate: Number(raw.rate) || 1.0,
    };
  } catch {
    return {
      vsUrl: 'http://127.0.0.1:3900',
      vsModel: 'omnivoice',
      vsVoice: '',
      vsApiKey: '',
      vsShareWithRoom: true,
      autoPregenOnAdd: false,
      rate: 1.0,
    };
  }
}

function saveConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {}
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBlob(b64, mime = 'audio/mpeg') {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

class VoiceStudioEngine {
  constructor() {
    this.enabled = true;
    this.config = loadConfig();
    this.vsVoices = [];
    this.vsModels = [];
    this.connected = false;

    this.runtimeCache = new Map(); // textKey -> { base64, mime }
    this.currentAudio = null;
    this.currentBlobUrl = null;
    this.pendingController = null;
  }

  setEnabled(flag) {
    this.enabled = !!flag;
    if (!this.enabled) this.stop();
  }

  updateConfig(patch = {}) {
    const prevKey = `${this.config.vsUrl}|${this.config.vsModel}|${this.config.vsVoice}|${this.config.rate}`;
    Object.assign(this.config, patch);
    if (this.config.vsUrl) {
      this.config.vsUrl = this.config.vsUrl.trim().replace(/\/+$/, '');
    }
    const nextKey = `${this.config.vsUrl}|${this.config.vsModel}|${this.config.vsVoice}|${this.config.rate}`;
    if (prevKey !== nextKey) {
      this.runtimeCache.clear();
    }
    saveConfig(this.config);
  }

  /**
   * Routes localhost requests through our CORS-free Python proxy (/api/tts-proxy)
   * when launched via start-local.bat, falling back to direct fetch otherwise.
   */
  async _vsFetch(path, options = {}) {
    const base = (this.config.vsUrl || 'http://127.0.0.1:3900').replace(/\/+$/, '');
    const targetUrl = `${base}${path}`;
    const headers = { ...(options.headers || {}) };
    if (this.config.vsApiKey) {
      headers.Authorization = `Bearer ${this.config.vsApiKey.trim()}`;
    }

    const isLocalOrigin = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (isLocalOrigin && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(targetUrl)) {
      const proxyUrl = `/api/tts-proxy?target=${encodeURIComponent(targetUrl)}`;
      try {
        const resp = await fetch(proxyUrl, { ...options, headers });
        if (resp.status !== 404 && resp.status !== 501) return resp;
      } catch {
        // Fallback to direct
      }
    }

    return fetch(targetUrl, { ...options, headers });
  }

  /**
   * Connects to VoiceStudio and loads all saved/cloned voices and available models.
   */
  async connectVoiceStudio() {
    let models = [];
    try {
      const wk = await this._vsFetch('/.well-known/voicestudio-speech', { method: 'GET' });
      if (wk.ok) {
        const meta = await wk.json();
        const rawM = Array.isArray(meta.models) ? meta.models : Array.isArray(meta.engines) ? meta.engines : [];
        models = rawM.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
      }
    } catch {}

    const resp = await this._vsFetch('/v1/audio/voices', { method: 'GET' });
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const j = await resp.json();
        if (j?.error) detail = typeof j.error === 'string' ? j.error : j.error.message || detail;
      } catch {}
      this.connected = false;
      throw new Error(`VoiceStudio не отвечает (${detail}). Проверь, запущена ли программа и верный ли порт.`);
    }

    const data = await resp.json();
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data?.voices)
        ? data.voices
        : Array.isArray(data?.data)
          ? data.data
          : [];

    const voices = rawList
      .map((v) => {
        if (typeof v === 'string') return { id: v, name: v, category: 'voice', language: '', isCustom: false };
        const id = v.id || v.voice_id || v.name || '';
        const name = v.name || id;
        return {
          id,
          name,
          category: v.category || v.type || '',
          language: v.language || v.lang || '',
          isCustom: /clone|custom|user|saved|design/i.test(`${v.category || ''} ${v.type || ''}`),
        };
      })
      .filter((v) => v.id);

    voices.sort((a, b) => {
      const scoreA = (a.isCustom ? 50 : 0) + (/ru/i.test(a.language) ? 20 : 0);
      const scoreB = (b.isCustom ? 50 : 0) + (/ru/i.test(b.language) ? 20 : 0);
      return scoreB - scoreA;
    });

    this.vsVoices = voices;
    this.vsModels = models;
    this.connected = true;

    if (!this.config.vsVoice && voices.length > 0) {
      this.updateConfig({ vsVoice: voices[0].id });
    }
    if (models.length > 0 && !models.includes(this.config.vsModel)) {
      this.updateConfig({ vsModel: models[0] });
    }

    return { voices, models };
  }

  /**
   * Synthesizes a single phrase via VoiceStudio -> returns compact { base64, mime }.
   */
  async synthesize(text, signal = null) {
    const clean = String(text || '').trim();
    if (!clean) return null;

    const cacheKey = `${this.config.vsModel}|${this.config.vsVoice}|${this.config.rate}|${clean}`;
    if (this.runtimeCache.has(cacheKey)) {
      return this.runtimeCache.get(cacheKey);
    }

    const request = async (format) => {
      const body = {
        model: this.config.vsModel || 'omnivoice',
        voice: this.config.vsVoice || 'alloy',
        input: clean,
        response_format: format,
      };
      if (this.config.rate && Math.abs(this.config.rate - 1) > 0.04) {
        body.speed = this.config.rate;
      }
      return this._vsFetch('/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    };

    // Prefer compact mp3 for fast P2P transfer & small exported packs, fallback to wav
    let resp = await request('mp3');
    let mime = 'audio/mpeg';
    if (!resp.ok) {
      resp = await request('wav');
      mime = 'audio/wav';
    }
    if (!resp.ok) {
      throw new Error(`Ошибка синтеза VoiceStudio (HTTP ${resp.status})`);
    }

    const ct = resp.headers.get('Content-Type');
    if (ct && ct.startsWith('audio/')) mime = ct.split(';')[0];

    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length < 80) throw new Error('Пустой аудио-ответ от VoiceStudio');

    const result = { base64: bytesToBase64(bytes), mime };
    this.runtimeCache.set(cacheKey, result);
    this.connected = true;
    return result;
  }

  /**
   * Pre-generates VoiceStudio audio for every step of one or more rounds UPFRONT!
   * Attaches `step.audio = { base64, mime }` (and `step.partAudios` when `includeParts` is true)
   * directly onto each round so in-game playback has ZERO delay (0ms)!
   * NEVER exposes step text or titles in progress callbacks (0% spoilers!).
   */
  async pregenerateRounds(rounds, {
    colorMode = 'color',
    includeParts = false,
    signal = null,
    onProgress = () => {},
  } = {}) {
    const tasks = [];
    rounds.forEach((round, rIdx) => {
      (round.steps || []).forEach((step, sIdx) => {
        const text = colorMode === 'bw' && step.bwText ? step.bwText : step.text;
        if (text && !step.audio?.base64) {
          tasks.push({ roundIdx: rIdx, stepIdx: sIdx, step, text, partIdx: null });
        }
        if (includeParts) {
          const parts = colorMode === 'bw' && step.bwParts ? step.bwParts : step.parts;
          if (Array.isArray(parts)) {
            parts.forEach((pt, pIdx) => {
              if (pt && !step.partAudios?.[pIdx]?.base64) {
                tasks.push({ roundIdx: rIdx, stepIdx: sIdx, step, text: pt, partIdx: pIdx });
              }
            });
          }
        }
      });
    });

    const total = tasks.length;
    if (total === 0) return { completed: 0, total: 0, aborted: false };

    let completed = 0;
    for (const t of tasks) {
      if (signal?.aborted) {
        return { completed, total, aborted: true };
      }
      onProgress({
        done: completed,
        total,
        roundNum: t.roundIdx + 1,
        roundsTotal: rounds.length,
        stepNum: t.stepIdx + 1,
      });

      const audio = await this.synthesize(t.text, signal);
      if (audio) {
        if (t.partIdx === null) {
          t.step.audio = audio;
          t.step.audioText = t.text;
        } else {
          if (!Array.isArray(t.step.partAudios)) t.step.partAudios = [];
          t.step.partAudios[t.partIdx] = { ...audio, text: t.text };
        }
      }
      completed += 1;
    }

    onProgress({
      done: completed,
      total,
      roundNum: rounds.length,
      roundsTotal: rounds.length,
      stepNum: rounds[rounds.length - 1]?.steps?.length || 0,
    });

    return { completed, total, aborted: false };
  }

  /**
   * Plays pre-generated or remote-streamed audio INSTANTLY (0ms delay!).
   */
  playAudioData(audioObj) {
    if (!audioObj?.base64) return false;
    this.stop();
    try {
      const blob = base64ToBlob(audioObj.base64, audioObj.mime || 'audio/mpeg');
      const url = URL.createObjectURL(blob);
      this.currentBlobUrl = url;
      const audio = new Audio(url);
      this.currentAudio = audio;
      audio.addEventListener('ended', () => {
        if (this.currentBlobUrl === url) {
          URL.revokeObjectURL(url);
          this.currentBlobUrl = null;
        }
      }, { once: true });
      audio.play().catch((e) => console.warn('[VoiceStudio] Autoplay blocked:', e));
      return true;
    } catch (err) {
      console.warn('[VoiceStudio] Failed playing audio:', err);
      return false;
    }
  }

  /**
   * On-demand VoiceStudio synthesis (used for "Проверить голос" or manual replay on an unvoiced step).
   */
  async speakOnDemand(text) {
    this.stop();
    const controller = new AbortController();
    this.pendingController = controller;
    try {
      const audio = await this.synthesize(text, controller.signal);
      this.pendingController = null;
      if (audio) this.playAudioData(audio);
      return audio;
    } catch (err) {
      this.pendingController = null;
      if (err?.name === 'AbortError') return null;
      throw err;
    }
  }

  stop() {
    if (this.pendingController) {
      try { this.pendingController.abort(); } catch {}
      this.pendingController = null;
    }
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
      } catch {}
      this.currentAudio = null;
    }
    if (this.currentBlobUrl) {
      try { URL.revokeObjectURL(this.currentBlobUrl); } catch {}
      this.currentBlobUrl = null;
    }
  }
}

export const tts = new VoiceStudioEngine();

export function countVoicedSteps(round) {
  const steps = round?.steps || [];
  const voiced = steps.filter((s) => Boolean(s.audio?.base64)).length;
  return { voiced, total: steps.length };
}
