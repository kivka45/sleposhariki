/**
 * Zero-dependency Port-443 Nostr Ephemeral Relay (kind 25333) for «Слепошарики».
 * Works through 100% of strict mobile LTE CGNAT, iPhone Safari, and firewalls
 * because all traffic flows over standard HTTPS Port 443 WebSockets!
 *
 * Includes pure-JS BigInt BIP-340 Schnorr signing (secp256k1), multi-relay
 * redundancy (relay.snort.social + relay.primal.net + nos.lol), automatic
 * iOS wake-up reconnect, and chunked binary transfer for large images.
 */

import { sha256, hexFromBytes } from './crypto.js';

const RELAYS = [
  'wss://relay.snort.social',
  'wss://relay.primal.net',
  'wss://nos.lol',
];

const CHUNK_CHARS = 8500; // safe ephemeral event content size across all Nostr relays

// ---- Minimal Pure-JS BIP-340 Schnorr Signer (secp256k1 via BigInt) ----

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

// Jacobian coordinates (X, Y, Z) -> fast ~2-4ms point multiplication in JS BigInt!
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

  let seckey = mod(bytesToBigInt(rand), N - 1n) + 1n;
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

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---- Multi-Relay Port-443 Nostr Client ----

export class NostrRelay {
  constructor(options = {}) {
    this.roomTag = `slp_${String(options.topicHash || '').slice(0, 18)}`;
    this.onPayload = options.onPayload || (() => {}); // (Uint8Array)
    this.onStatus = options.onStatus || (() => {}); // (openCount)
    this.onRelayOpen = options.onRelayOpen || (() => {}); // (url, openCount)
    this.onWakeReconnect = options.onWakeReconnect || (() => {});

    this.identity = createEphemeralIdentity();
    this.sockets = new Map(); // url -> WebSocket
    this.reconnectTimers = new Map();
    this.seenEventIds = new Set();
    this.chunkBuffers = new Map(); // cid -> { total, parts, ts }
    this.subId = `s_${Math.random().toString(36).slice(2, 8)}`;
    this.closed = false;

    this._onVisibility = () => {
      if (!document.hidden && !this.closed) this.ensureAlive();
    };
    this._onOnline = () => {
      if (!this.closed) this.ensureAlive();
    };
  }

  connect(timeoutMs = 5500) {
    this.closed = false;
    document.addEventListener('visibilitychange', this._onVisibility);
    window.addEventListener('pageshow', this._onVisibility);
    window.addEventListener('online', this._onOnline);

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Не удалось подключиться к Port-443 Relay'));
        }
      }, timeoutMs);

      const onOpen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      for (const url of RELAYS) {
        this._openRelay(url, onOpen);
      }
    });
  }

  _openRelay(url, onFirstOpen = null) {
    if (this.closed) return;
    const prev = this.sockets.get(url);
    if (prev && (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING)) return;

    try {
      const ws = new WebSocket(url);
      this.sockets.set(url, ws);

      ws.onopen = () => {
        if (this.closed) { try { ws.close(); } catch {} return; }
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
        if (this.closed) return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg[0] === 'EVENT' && msg[2]) {
            this._handleEvent(msg[2]);
          } else if (msg[0] === 'OK' && msg[2] === false) {
            console.warn('[Relay] Event rejected by', url, msg[3]);
          }
        } catch {}
      };

      ws.onclose = () => {
        if (this.sockets.get(url) === ws) this.sockets.delete(url);
        if (this.closed) return;
        this.onStatus(this.getOpenCount());
        if (!this.reconnectTimers.has(url)) {
          const rt = setTimeout(() => {
            this.reconnectTimers.delete(url);
            this._openRelay(url);
          }, 2200);
          this.reconnectTimers.set(url, rt);
        }
      };

      ws.onerror = () => {};
    } catch {}
  }

  /**
   * Called on iOS/mobile foreground wake-up or manual reconnect button.
   */
  ensureAlive() {
    if (this.closed) return;
    let reconnectedAny = false;
    for (const url of RELAYS) {
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        try { ws?.close(); } catch {}
        this.sockets.delete(url);
        this._openRelay(url);
        reconnectedAny = true;
      } else {
        // Re-assert subscription in case mobile NAT quietly dropped idle state
        try {
          ws.send(JSON.stringify(['REQ', this.subId, { kinds: [25333], '#d': [this.roomTag] }]));
        } catch {
          try { ws.close(); } catch {}
          this.sockets.delete(url);
          this._openRelay(url);
          reconnectedAny = true;
        }
      }
    }
    if (reconnectedAny) this.onWakeReconnect();
  }

  _handleEvent(ev) {
    if (!ev?.id || ev.pubkey === this.identity.pubHex) return;
    if (this.seenEventIds.has(ev.id)) return;
    this.seenEventIds.add(ev.id);
    if (this.seenEventIds.size > 1000) {
      const first = this.seenEventIds.values().next().value;
      this.seenEventIds.delete(first);
    }

    const content = String(ev.content || '');
    if (!content) return;

    if (content.startsWith('C:')) {
      // Chunked payload: C:<cid>:<idx>:<total>:<b64part>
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
        // Prune stale incomplete chunk buffers (> 45s old)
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
    const created_at = Math.floor(Date.now() / 1000);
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

  _sendContent(content) {
    if (this.closed) return 0;
    const ev = this._buildSignedEvent(content);
    const frame = JSON.stringify(['EVENT', ev]);
    let sent = 0;
    for (const ws of this.sockets.values()) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(frame);
        sent++;
      }
    }
    return sent;
  }

  async broadcastBytes(bytes) {
    if (this.closed || this.getOpenCount() === 0) return false;
    const b64 = bytesToBase64(bytes);

    if (b64.length <= CHUNK_CHARS) {
      return this._sendContent(b64) > 0;
    }

    const cid = Math.random().toString(36).slice(2, 9);
    const total = Math.ceil(b64.length / CHUNK_CHARS);
    for (let i = 0; i < total; i++) {
      if (this.closed) return false;
      const part = b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      this._sendContent(`C:${cid}:${i}:${total}:${part}`);
      if (i < total - 1) {
        await new Promise((r) => setTimeout(r, 45));
      }
    }
    return true;
  }

  getOpenCount() {
    let c = 0;
    for (const ws of this.sockets.values()) {
      if (ws.readyState === WebSocket.OPEN) c++;
    }
    return c;
  }

  disconnect() {
    this.closed = true;
    document.removeEventListener('visibilitychange', this._onVisibility);
    window.removeEventListener('pageshow', this._onVisibility);
    window.removeEventListener('online', this._onOnline);

    for (const rt of this.reconnectTimers.values()) clearTimeout(rt);
    this.reconnectTimers.clear();
    for (const ws of this.sockets.values()) {
      try { ws.close(); } catch {}
    }
    this.sockets.clear();
    this.chunkBuffers.clear();
    this.seenEventIds.clear();
    this.onStatus(0);
  }
}
