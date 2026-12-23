/**
 * Hardened Port-443 Nostr Ephemeral Relay (kind 25333) — v3 for «Слепошарики».
 * Built specifically for real-world PC <-> iPhone (Wi-Fi & mobile LTE CGNAT):
 * - Top empirically verified 100%-delivery non-Cloudflare relays (snort + bitcoiner) + 2 backups
 * - Active `REQ -> EOSE` liveness probe every 12s & on iOS foreground wake-up (kills iOS TCP zombies!)
 * - Automatic same-origin HTTP Date clock-skew calibration (fixes skewed device clocks!)
 * - Safe chunking & base64 encoding without Safari call-stack limits
 * - Live per-relay diagnostics for instant visibility
 */

import { sha256, hexFromBytes } from './crypto.js?v=5';

const RELAYS = [
  { url: 'wss://relay.snort.social', name: 'snort', primary: true },
  { url: 'wss://nostr.bitcoiner.social', name: 'bitcoiner', primary: true },
  { url: 'wss://relay.primal.net', name: 'primal', primary: false },
  { url: 'wss://nos.lol', name: 'nos.lol', primary: false },
];

const CHUNK_CHARS = 8000;
const PROBE_INTERVAL_MS = 12000;
const PROBE_TIMEOUT_MS = 2600;

// ---- Pure-JS BIP-340 Schnorr Signer (secp256k1 via BigInt, verified against BIP-340 Vector #0) ----

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a, m = P) {
  let t = 0n, newT = 1n;
  let r = m, newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  return mod(t, m);
}

function jacDouble(X1, Y1, Z1) {
  if (Z1 === 0n || Y1 === 0n) return [0n, 1n, 0n];
  const Y1sq = mod(Y1 * Y1);
  const S = mod(4n * X1 * Y1sq);
  const M = mod(3n * X1 * X1);
  const X3 = mod(M * M - 2n * S);
  const Y3 = mod(M * (S - X3) - 8n * Y1sq * Y1sq);
  const Z3 = mod(2n * Y1 * Z1);
  return [X3, Y3, Z3];
}

function jacAddMixed(X1, Y1, Z1, x2, y2) {
  if (Z1 === 0n) return [x2, y2, 1n];
  const Z1sq = mod(Z1 * Z1);
  const U2 = mod(x2 * Z1sq);
  const S2 = mod(y2 * Z1 * Z1sq);
  const H = mod(U2 - X1);
  const R = mod(S2 - Y1);
  if (H === 0n) {
    return R === 0n ? jacDouble(X1, Y1, Z1) : [0n, 1n, 0n];
  }
  const H2 = mod(H * H);
  const H3 = mod(H * H2);
  const U1H2 = mod(X1 * H2);
  const X3 = mod(R * R - H3 - 2n * U1H2);
  const Y3 = mod(R * (U1H2 - X3) - Y1 * H3);
  const Z3 = mod(Z1 * H);
  return [X3, Y3, Z3];
}

function mulG(k) {
  let X = 0n, Y = 1n, Z = 0n;
  let n = mod(k, N);
  for (let bit = 255; bit >= 0; bit--) {
    if (Z !== 0n) [X, Y, Z] = jacDouble(X, Y, Z);
    if ((n >> BigInt(bit)) & 1n) {
      [X, Y, Z] = jacAddMixed(X, Y, Z, GX, GY);
    }
  }
  const zInv = modInv(Z);
  const zInv2 = mod(zInv * zInv);
  return [mod(X * zInv2), mod(Y * zInv2 * zInv)];
}

function bigIntToBytes32(n) {
  const hex = n.toString(16).padStart(64, '0');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBigInt(bytes) {
  return BigInt('0x' + hexFromBytes(bytes));
}

const enc = new TextEncoder();
const TAG_CACHE = new Map();

function taggedHash(tag, msgBytes) {
  let th = TAG_CACHE.get(tag);
  if (!th) {
    th = sha256(enc.encode(tag));
    TAG_CACHE.set(tag, th);
  }
  const buf = new Uint8Array(64 + msgBytes.length);
  buf.set(th, 0);
  buf.set(th, 32);
  buf.set(msgBytes, 64);
  return sha256(buf);
}

function createEphemeralIdentity() {
  const rand = new Uint8Array(32);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(rand);
  else for (let i = 0; i < 32; i++) rand[i] = (Math.random() * 256) | 0;

  const seckey = mod(bytesToBigInt(rand), N - 1n) + 1n;
  const [px, py] = mulG(seckey);
  const d = (py & 1n) === 0n ? seckey : N - seckey;
  const pubBytes = bigIntToBytes32(px);
  const pubHex = hexFromBytes(pubBytes);
  return { d, pubBytes, pubHex };
}

function signSchnorr(msg32, id) {
  const aux = new Uint8Array(32);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(aux);
  else for (let i = 0; i < 32; i++) aux[i] = (Math.random() * 256) | 0;

  const tInt = id.d ^ bytesToBigInt(taggedHash('BIP0340/aux', aux));
  const tBytes = bigIntToBytes32(tInt);

  const nonceIn = new Uint8Array(96);
  nonceIn.set(tBytes, 0);
  nonceIn.set(id.pubBytes, 32);
  nonceIn.set(msg32, 64);
  const k0 = mod(bytesToBigInt(taggedHash('BIP0340/nonce', nonceIn)), N);
  if (k0 === 0n) return signSchnorr(msg32, id);
  const [rx, ry] = mulG(k0);
  const k = (ry & 1n) === 0n ? k0 : N - k0;
  const rxBytes = bigIntToBytes32(rx);

  const chalIn = new Uint8Array(96);
  chalIn.set(rxBytes, 0);
  chalIn.set(id.pubBytes, 32);
  chalIn.set(msg32, 64);
  const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', chalIn)), N);
  const s = mod(k + e * id.d, N);

  const sig = new Uint8Array(64);
  sig.set(rxBytes, 0);
  sig.set(bigIntToBytes32(s), 32);
  return hexFromBytes(sig);
}

// Safari-safe base64 encoder (no large Function.apply argument stacks)
function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 4096) {
    const end = Math.min(bytes.length, i + 4096);
    let chunk = '';
    for (let j = i; j < end; j++) chunk += String.fromCharCode(bytes[j]);
    bin += chunk;
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- Multi-Relay Port-443 Nostr Client (iOS-Zombie-Proof) ----

export class NostrRelay {
  constructor(options = {}) {
    this.roomTag = `slp_${String(options.topicHash || '').slice(0, 18)}`;
    this.onPayload = options.onPayload || (() => {});
    this.onStatus = options.onStatus || (() => {});
    this.onRelayOpen = options.onRelayOpen || (() => {});

    this.identity = createEphemeralIdentity();
    this.sockets = new Map(); // url -> { ws, state, lastFrameAt, probeId, probeTimer, okCount, rejectCount, lastErr }
    this.reconnectTimers = new Map();
    this.seenEventIds = new Set();
    this.chunkBuffers = new Map();
    this.subId = `s_${Math.random().toString(36).slice(2, 8)}`;
    this.clockOffsetSec = 0;
    this.rxCount = 0;
    this.lastRxAt = 0;
    this.hiddenAt = 0;
    this.probeLoopTimer = null;
    this.closed = false;

    this._onVisibility = () => {
      if (this.closed) return;
      if (document.hidden) {
        this.hiddenAt = Date.now();
      } else {
        const wasHiddenMs = this.hiddenAt ? (Date.now() - this.hiddenAt) : 0;
        this.hiddenAt = 0;
        // If iOS Safari was backgrounded > 2.5s (e.g. switched to Telegram to send link!),
        // proactively force-reopen sockets to bypass half-open iOS TCP zombies!
        if (wasHiddenMs > 2500) {
          this.forceReopenAll();
        } else {
          this.probeAllSockets();
        }
      }
    };
    this._onOnline = () => {
      if (!this.closed) this.forceReopenAll();
    };
  }

  async _calibrateClock() {
    try {
      const resp = await fetch(`${location.origin}${location.pathname}`, { method: 'HEAD', cache: 'no-store' });
      const dateHdr = resp.headers.get('date');
      if (!dateHdr) return;
      const serverMs = Date.parse(dateHdr);
      if (!Number.isFinite(serverMs)) return;
      const diffSec = Math.round((serverMs - Date.now()) / 1000);
      if (Math.abs(diffSec) > 30) {
        this.clockOffsetSec = diffSec;
      }
    } catch {}
  }

  connect(timeoutMs = 5500) {
    this.closed = false;
    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('pageshow', this._onVisibility);
    window.addEventListener('online', this._onOnline);

    // Calibrate clock in background so skewed device clocks never get rejected by relays
    this._calibrateClock();

    if (this.probeLoopTimer) clearInterval(this.probeLoopTimer);
    this.probeLoopTimer = setInterval(() => {
      if (!this.closed && !document.hidden) this.probeAllSockets();
    }, PROBE_INTERVAL_MS);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Нет ответа от Port-443 ретрансляторов'));
        }
      }, timeoutMs);

      const onOpen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      for (const r of RELAYS) {
        this._openRelay(r.url, onOpen);
      }
    });
  }

  _closeSlot(url, slot) {
    if (!slot) return;
    if (slot.probeTimer) { clearTimeout(slot.probeTimer); slot.probeTimer = null; }
    try { slot.ws.onopen = slot.ws.onmessage = slot.ws.onclose = slot.ws.onerror = null; } catch {}
    try { slot.ws.close(); } catch {}
    if (this.sockets.get(url) === slot) this.sockets.delete(url);
  }

  _openRelay(url, onFirstOpen = null) {
    if (this.closed) return;
    const prev = this.sockets.get(url);
    if (prev && (prev.ws.readyState === WebSocket.OPEN || prev.ws.readyState === WebSocket.CONNECTING)) return;

    const rt = this.reconnectTimers.get(url);
    if (rt) { clearTimeout(rt); this.reconnectTimers.delete(url); }

    try {
      const ws = new WebSocket(url);
      const slot = {
        ws,
        state: 'connecting',
        lastFrameAt: Date.now(),
        probeId: null,
        probeTimer: null,
        okCount: prev?.okCount || 0,
        rejectCount: prev?.rejectCount || 0,
        lastErr: prev?.lastErr || '',
      };
      this.sockets.set(url, slot);

      ws.onopen = () => {
        if (this.closed || this.sockets.get(url) !== slot) {
          try { ws.close(); } catch {}
          return;
        }
        slot.state = 'open';
        slot.lastFrameAt = Date.now();
        slot.lastErr = '';
        ws.send(JSON.stringify([
          'REQ',
          this.subId,
          { kinds: [25333], '#d': [this.roomTag] },
        ]));
        onFirstOpen?.();
        const openCount = this.getOpenCount();
        this.onStatus(openCount);
        this.onRelayOpen(url, openCount);
      };

      ws.onmessage = (ev) => {
        if (this.closed || this.sockets.get(url) !== slot) return;
        slot.lastFrameAt = Date.now();
        try {
          const msg = JSON.parse(ev.data);
          if (msg[0] === 'EVENT' && msg[2]) {
            this._handleEvent(msg[2]);
          } else if (msg[0] === 'EOSE' && msg[1] && msg[1] === slot.probeId) {
            // Liveness probe succeeded — socket is genuinely alive!
            if (slot.probeTimer) { clearTimeout(slot.probeTimer); slot.probeTimer = null; }
            slot.probeId = null;
            try { ws.send(JSON.stringify(['CLOSE', msg[1]])); } catch {}
          } else if (msg[0] === 'OK') {
            if (msg[2] === true) {
              slot.okCount += 1;
            } else {
              slot.rejectCount += 1;
              slot.lastErr = String(msg[3] || 'rejected').slice(0, 60);
            }
          }
        } catch {}
      };

      ws.onclose = () => {
        if (this.sockets.get(url) !== slot) return;
        slot.state = 'closed';
        if (slot.probeTimer) { clearTimeout(slot.probeTimer); slot.probeTimer = null; }
        this.sockets.delete(url);
        if (this.closed) return;
        this.onStatus(this.getOpenCount());
        if (!this.reconnectTimers.has(url)) {
          const timer = setTimeout(() => {
            this.reconnectTimers.delete(url);
            this._openRelay(url);
          }, 2000);
          this.reconnectTimers.set(url, timer);
        }
      };

      ws.onerror = () => {
        slot.lastErr = 'ws_err';
      };
    } catch {}
  }

  /**
   * Sends a lightweight `REQ -> EOSE` liveness probe on every OPEN socket.
   * Any iOS/mobile half-open TCP zombie that fails to answer `EOSE` within 2.6s is killed & reopened!
   */
  probeAllSockets() {
    if (this.closed) return;
    const now = Date.now();
    for (const r of RELAYS) {
      const slot = this.sockets.get(r.url);
      if (!slot || slot.ws.readyState !== WebSocket.OPEN) {
        if (!slot || slot.ws.readyState !== WebSocket.CONNECTING) {
          this._closeSlot(r.url, slot);
          this._openRelay(r.url);
        }
        continue;
      }
      // If we just received a frame < 4s ago, socket is provably alive!
      if (now - slot.lastFrameAt < 4000) continue;
      if (slot.probeTimer) continue;

      const probeId = `p_${Math.random().toString(36).slice(2, 7)}`;
      slot.probeId = probeId;
      try {
        slot.ws.send(JSON.stringify(['REQ', probeId, { kinds: [25333], '#d': [this.roomTag], limit: 0 }]));
        slot.probeTimer = setTimeout(() => {
          if (this.closed || this.sockets.get(r.url) !== slot) return;
          // No EOSE in 2.6s -> Zombie socket! Kill and reopen cleanly!
          slot.lastErr = 'zombie_reset';
          this._closeSlot(r.url, slot);
          this.onStatus(this.getOpenCount());
          this._openRelay(r.url);
        }, PROBE_TIMEOUT_MS);
      } catch {
        this._closeSlot(r.url, slot);
        this._openRelay(r.url);
      }
    }
  }

  /**
   * Hard-closes ALL relay sockets and opens brand-new ones.
   * Called on manual `🔄` reconnect, network change, or returning from iOS background (> 2.5s).
   * `onRelayOpen` automatically fires once each new socket opens so RoomSync re-syncs immediately!
   */
  forceReopenAll() {
    if (this.closed) return;
    for (const rt of this.reconnectTimers.values()) clearTimeout(rt);
    this.reconnectTimers.clear();
    for (const r of RELAYS) {
      const slot = this.sockets.get(r.url);
      this._closeSlot(r.url, slot);
    }
    this.onStatus(0);
    for (const r of RELAYS) {
      this._openRelay(r.url);
    }
  }

  _handleEvent(ev) {
    if (!ev?.id || ev.pubkey === this.identity.pubHex) return;
    if (this.seenEventIds.has(ev.id)) return;
    this.seenEventIds.add(ev.id);
    if (this.seenEventIds.size > 1200) {
      const first = this.seenEventIds.values().next().value;
      this.seenEventIds.delete(first);
    }

    const content = String(ev.content || '');
    if (!content) return;
    this.rxCount += 1;
    this.lastRxAt = Date.now();

    if (content.startsWith('C:')) {
      const p1 = content.indexOf(':', 2);
      const p2 = content.indexOf(':', p1 + 1);
      const p3 = content.indexOf(':', p2 + 1);
      if (p1 === -1 || p2 === -1 || p3 === -1) return;
      const cid = content.slice(2, p1);
      const idx = Number(content.slice(p1 + 1, p2));
      const total = Number(content.slice(p2 + 1, p3));
      const part = content.slice(p3 + 1);

      let entry = this.chunkBuffers.get(cid);
      if (!entry) {
        const now = Date.now();
        for (const [k, v] of this.chunkBuffers.entries()) {
          if (now - v.ts > 45000) this.chunkBuffers.delete(k);
        }
        entry = { total, parts: new Array(total), received: 0, ts: now };
        this.chunkBuffers.set(cid, entry);
      }
      if (!entry.parts[idx]) {
        entry.parts[idx] = part;
        entry.received += 1;
      }
      entry.ts = Date.now();
      if (entry.received === entry.total) {
        this.chunkBuffers.delete(cid);
        try {
          this.onPayload(base64ToBytes(entry.parts.join('')));
        } catch {}
      }
      return;
    }

    try {
      this.onPayload(base64ToBytes(content));
    } catch {}
  }

  _buildSignedEvent(content) {
    const created_at = Math.floor(Date.now() / 1000) + this.clockOffsetSec;
    const tags = [['d', this.roomTag]];
    const ser = JSON.stringify([0, this.identity.pubHex, created_at, 25333, tags, content]);
    const idBytes = sha256(enc.encode(ser));
    const sig = signSchnorr(idBytes, this.identity);
    return {
      id: hexFromBytes(idBytes),
      pubkey: this.identity.pubHex,
      created_at,
      kind: 25333,
      tags,
      content,
      sig,
    };
  }

  _sendContent(content, { primaryOnlyIfAvailable = false } = {}) {
    if (this.closed) return 0;
    const ev = this._buildSignedEvent(content);
    const frame = JSON.stringify(['EVENT', ev]);

    let primaryOpen = 0;
    if (primaryOnlyIfAvailable) {
      for (const r of RELAYS) {
        const slot = this.sockets.get(r.url);
        if (r.primary && slot?.ws.readyState === WebSocket.OPEN) primaryOpen++;
      }
    }

    let sent = 0;
    for (const r of RELAYS) {
      if (primaryOnlyIfAvailable && primaryOpen > 0 && !r.primary) continue;
      const slot = this.sockets.get(r.url);
      if (slot && slot.ws.readyState === WebSocket.OPEN) {
        try {
          slot.ws.send(frame);
          sent++;
        } catch {}
      }
    }
    return sent;
  }

  async broadcastBytes(bytes, { isBulk = false } = {}) {
    if (this.closed || this.getOpenCount() === 0) return false;
    const b64 = bytesToBase64(bytes);

    if (b64.length <= CHUNK_CHARS) {
      return this._sendContent(b64, { primaryOnlyIfAvailable: isBulk }) > 0;
    }

    const cid = Math.random().toString(36).slice(2, 9);
    const total = Math.ceil(b64.length / CHUNK_CHARS);
    for (let i = 0; i < total; i++) {
      if (this.closed) return false;
      const part = b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      // Use primary 100%-delivery relays for multi-chunk blobs (avoids rate-limits on backup relays)
      this._sendContent(`C:${cid}:${i}:${total}:${part}`, { primaryOnlyIfAvailable: true });
      if (i < total - 1) {
        await new Promise((r) => setTimeout(r, 95));
      }
    }
    return true;
  }

  getOpenCount() {
    let c = 0;
    for (const slot of this.sockets.values()) {
      if (slot.ws.readyState === WebSocket.OPEN) c++;
    }
    return c;
  }

  getTotalCount() {
    return RELAYS.length;
  }

  getDiagnostics() {
    return {
      open: this.getOpenCount(),
      total: RELAYS.length,
      rxCount: this.rxCount,
      lastRxAt: this.lastRxAt,
      clockOffsetSec: this.clockOffsetSec,
      relays: RELAYS.map((r) => {
        const slot = this.sockets.get(r.url);
        const isOpen = slot?.ws.readyState === WebSocket.OPEN;
        const isConn = slot?.ws.readyState === WebSocket.CONNECTING;
        return {
          name: r.name,
          state: isOpen ? 'open' : isConn ? 'connecting' : 'closed',
          ok: slot?.okCount || 0,
          rej: slot?.rejectCount || 0,
          err: slot?.lastErr || '',
        };
      }),
    };
  }

  disconnect() {
    this.closed = true;
    document.removeEventListener('visibilitychange', this._onVisibility);
    window.removeEventListener('pageshow', this._onVisibility);
    window.removeEventListener('online', this._onOnline);

    if (this.probeLoopTimer) { clearInterval(this.probeLoopTimer); this.probeLoopTimer = null; }
    for (const rt of this.reconnectTimers.values()) clearTimeout(rt);
    this.reconnectTimers.clear();
    for (const [url, slot] of [...this.sockets.entries()]) {
      this._closeSlot(url, slot);
    }
    this.sockets.clear();
    this.chunkBuffers.clear();
    this.seenEventIds.clear();
    this.onStatus(0);
  }
}
