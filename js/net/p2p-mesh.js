/**
 * Glare-Free WebRTC P2P DataChannel Mesh — v3 for «Слепошарики».
 * Fixes ALL real-world PC <-> iPhone (Wi-Fi & mobile LTE) WebRTC issues:
 * - Zero mutual-suicide glare: in-flight attempts NEVER kill each other; first `dc.onopen` wins
 *   with deterministic duplicate tie-breaker!
 * - Dual WebRTC signaling: supports BOTH Port-443 Nostr Relay signaling (zero Cloudflare dependency!)
 *   AND WebTorrent tracker signaling.
 * - Smart LTE ICE gathering (up to 3.4s, resolves 380ms after srflx/relay).
 * - iOS foreground wake-up + 3.5s ICE disconnected recovery + 12s silence watchdog.
 */

const TRACKERS = [
  'wss://tracker.openwebtorrent.com',
];

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.stunprotocol.org:3478' },
];

const OFFER_POOL_SIZE = 2;
const OFFER_TTL_MS = 24000;
const MAX_DC_CHUNK = 14000;

function make20CharPeerId(seed = '') {
  const clean = String(seed).replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  let out = `-SP03-${clean}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  while (out.length < 20) out += chars[(Math.random() * chars.length) | 0];
  return out.slice(0, 20);
}

function waitForIceGathering(pc, maxMs = 3400) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let done = false;
    let earlyTimer = null;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(maxTimer);
      clearTimeout(earlyTimer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCand = (ev) => {
      if (!ev.candidate) {
        finish();
        return;
      }
      const c = ev.candidate.candidate || '';
      if ((c.includes('typ srflx') || c.includes('typ relay')) && !earlyTimer) {
        earlyTimer = setTimeout(finish, 380);
      }
    };
    const maxTimer = setTimeout(finish, maxMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCand);
  });
}

export class P2PMesh {
  constructor(options = {}) {
    this.infoHash = String(options.infoHash || '').slice(0, 20).padEnd(20, '0');
    this.clientId = String(options.clientId || '');
    this.peerId = make20CharPeerId(this.clientId);
    this.onMessage = options.onMessage || (() => {});
    this.onPeerOpen = options.onPeerOpen || (() => {});
    this.onPeerClose = options.onPeerClose || (() => {});
    this.onPeerCountChange = options.onPeerCountChange || (() => {});

    this.sockets = new Map();
    this.pendingOffers = new Map(); // tracker offerId -> { offerId, pc, dc, offer, createdAt }
    this.directPending = new Map(); // relay offerId -> { offerId, remoteClientId, pc, dc, createdAt }
    this.attempts = new Set(); // in-flight (not yet open) peer connection attempts — never kill each other!
    this.peers = new Map(); // remoteKey -> OPEN peerObj ONLY!
    this.handledOffers = new Set();

    this.closed = false;
    this.announceTimer = null;
    this.watchdogTimer = null;
    this.reconnectTimers = new Map();

    this._onWake = () => {
      if (!document.hidden && !this.closed) this.nudgeReconnect();
    };
  }

  async connect() {
    this.closed = false;
    document.addEventListener('visibilitychange', this._onWake);
    window.addEventListener('pageshow', this._onWake);
    window.addEventListener('online', this._onWake);

    await this._replenishOfferPool();
    for (const url of TRACKERS) {
      this._openTracker(url);
    }
    this._startLoops();
  }

  _startLoops() {
    if (this.announceTimer) clearInterval(this.announceTimer);
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);

    let ticks = 0;
    this.announceTimer = setInterval(async () => {
      if (this.closed || document.hidden) return;
      ticks += 1;
      const openCount = this.getOpenPeerCount();
      if (openCount > 0 && ticks % 3 !== 0) return;

      await this._replenishOfferPool();
      for (const ws of this.sockets.values()) {
        if (ws.readyState === WebSocket.OPEN) this._sendAnnounce(ws);
      }
    }, 7500);

    // Watchdog: kill zombie silent DataChannels (> 12s) and expire stale in-flight attempts (> 14s)
    this.watchdogTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      for (const [key, peer] of [...this.peers.entries()]) {
        if (peer.open && (now - peer.lastRxAt) > 12000) {
          this._teardownOpenPeer(key, peer);
          this.nudgeReconnect();
        }
      }
      for (const att of [...this.attempts]) {
        if (now - att.createdAt > 14000) {
          this._disposeAttempt(att);
        }
      }
      for (const [id, entry] of [...this.directPending.entries()]) {
        if (now - entry.createdAt > 18000) {
          try { entry.dc.close(); entry.pc.close(); } catch {}
          this.directPending.delete(id);
        }
      }
    }, 3500);
  }

  async nudgeReconnect() {
    if (this.closed) return;
    for (const e of this.pendingOffers.values()) {
      try { e.dc.close(); e.pc.close(); } catch {}
    }
    this.pendingOffers.clear();
    await this._replenishOfferPool();

    for (const url of TRACKERS) {
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        try { ws?.close(); } catch {}
        this.sockets.delete(url);
        this._openTracker(url);
      } else {
        this._sendAnnounce(ws);
      }
    }
  }

  // ---- Direct Port-443 Relay WebRTC Signaling (Zero Cloudflare dependency, Zero glare!) ----

  hasOpenPeer(remoteKey) {
    const p = this.peers.get(remoteKey);
    return Boolean(p && p.open);
  }

  async createDirectOfferFor(remoteClientId) {
    if (this.closed || this.hasOpenPeer(remoteClientId)) return null;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const dc = pc.createDataChannel('slepo', { ordered: true });
    dc.binaryType = 'arraybuffer';

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 3400);
    if (this.closed) { try { dc.close(); pc.close(); } catch {} return null; }

    const offerId = `d_${Math.random().toString(36).slice(2, 10)}`;
    this.directPending.set(offerId, { offerId, remoteClientId, pc, dc, createdAt: Date.now() });
    return { offerId, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } };
  }

  async handleDirectOffer(remoteClientId, offerId, sdp) {
    if (this.closed || this.hasOpenPeer(remoteClientId) || !sdp) return null;
    const dedupe = `dir:${remoteClientId}:${offerId}`;
    if (this.handledOffers.has(dedupe)) return null;
    this.handledOffers.add(dedupe);

    try {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      const attempt = {
        remoteKey: remoteClientId,
        pc,
        dc: null,
        initiator: false,
        open: false,
        createdAt: Date.now(),
        lastRxAt: Date.now(),
        discTimer: null,
        rxBuffers: new Map(),
      };
      this.attempts.add(attempt);

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        dc.binaryType = 'arraybuffer';
        attempt.dc = dc;
        this._wireAttemptChannel(attempt);
      };

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc, 3400);
      if (this.closed) { this._disposeAttempt(attempt); return null; }

      return { offerId, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } };
    } catch {
      return null;
    }
  }

  async handleDirectAnswer(remoteClientId, offerId, sdp) {
    const entry = this.directPending.get(offerId);
    if (!entry || !sdp || this.closed) return;
    this.directPending.delete(offerId);

    if (this.hasOpenPeer(remoteClientId)) {
      try { entry.dc.close(); entry.pc.close(); } catch {}
      return;
    }

    try {
      const attempt = {
        remoteKey: remoteClientId,
        pc: entry.pc,
        dc: entry.dc,
        initiator: true,
        open: false,
        createdAt: Date.now(),
        lastRxAt: Date.now(),
        discTimer: null,
        rxBuffers: new Map(),
      };
      this.attempts.add(attempt);
      this._wireAttemptChannel(attempt);
      await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
    } catch {
      try { entry.dc.close(); entry.pc.close(); } catch {}
    }
  }

  // ---- WebTorrent Tracker Signaling ----

  _openTracker(url) {
    if (this.closed) return;
    try {
      const ws = new WebSocket(url);
      this.sockets.set(url, ws);

      ws.onopen = async () => {
        if (this.closed) { try { ws.close(); } catch {} return; }
        await this._replenishOfferPool();
        this._sendAnnounce(ws);
      };

      ws.onmessage = (ev) => {
        if (this.closed) return;
        try {
          const msg = JSON.parse(ev.data);
          this._handleTrackerMessage(ws, msg);
        } catch {}
      };

      ws.onclose = () => {
        if (this.sockets.get(url) === ws) this.sockets.delete(url);
        if (this.closed) return;
        if (!this.reconnectTimers.has(url)) {
          const rt = setTimeout(() => {
            this.reconnectTimers.delete(url);
            this._openTracker(url);
          }, 2600);
          this.reconnectTimers.set(url, rt);
        }
      };

      ws.onerror = () => {};
    } catch {}
  }

  async _createOfferEntry() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const dc = pc.createDataChannel('slepo', { ordered: true });
    dc.binaryType = 'arraybuffer';

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 3400);

    const offerId = `o_${Math.random().toString(36).slice(2, 10)}`;
    const entry = {
      offerId,
      pc,
      dc,
      offer: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
      createdAt: Date.now(),
    };
    this.pendingOffers.set(offerId, entry);
    return entry;
  }

  async _replenishOfferPool() {
    const now = Date.now();
    for (const [id, e] of this.pendingOffers.entries()) {
      if (now - e.createdAt > OFFER_TTL_MS) {
        try { e.dc.close(); e.pc.close(); } catch {}
        this.pendingOffers.delete(id);
      }
    }
    const needed = Math.max(0, OFFER_POOL_SIZE - this.pendingOffers.size);
    if (needed === 0) return;
    await Promise.all(Array.from({ length: needed }, () => this._createOfferEntry().catch(() => null)));
  }

  _sendAnnounce(ws) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const offers = [];
    for (const e of this.pendingOffers.values()) {
      offers.push({ offer_id: e.offerId, offer: e.offer });
    }
    ws.send(JSON.stringify({
      action: 'announce',
      info_hash: this.infoHash,
      peer_id: this.peerId,
      numwant: 8,
      uploaded: 0,
      downloaded: 0,
      left: 1,
      offers,
    }));
  }

  async _handleTrackerMessage(ws, msg) {
    if (!msg || msg.peer_id === this.peerId) return;

    // Case 1: Incoming SDP Offer from another peer
    if (msg.offer && msg.offer_id && msg.peer_id) {
      const dedupeKey = `${msg.peer_id}:${msg.offer_id}`;
      if (this.handledOffers.has(dedupeKey)) return;
      this.handledOffers.add(dedupeKey);
      if (this.handledOffers.size > 300) {
        const first = this.handledOffers.values().next().value;
        this.handledOffers.delete(first);
      }

      if (this.hasOpenPeer(msg.peer_id)) return;

      try {
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const attempt = {
          remoteKey: msg.peer_id,
          pc,
          dc: null,
          initiator: false,
          open: false,
          createdAt: Date.now(),
          lastRxAt: Date.now(),
          discTimer: null,
          rxBuffers: new Map(),
        };
        this.attempts.add(attempt);

        pc.ondatachannel = (ev) => {
          const dc = ev.channel;
          dc.binaryType = 'arraybuffer';
          attempt.dc = dc;
          this._wireAttemptChannel(attempt);
        };

        await pc.setRemoteDescription(new RTCSessionDescription(msg.offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await waitForIceGathering(pc, 3400);

        if (ws.readyState === WebSocket.OPEN && !this.closed) {
          ws.send(JSON.stringify({
            action: 'announce',
            info_hash: this.infoHash,
            peer_id: this.peerId,
            to_peer_id: msg.peer_id,
            offer_id: msg.offer_id,
            answer: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
          }));
        }
      } catch {}
      return;
    }

    // Case 2: Incoming SDP Answer to one of our pending offers
    if (msg.answer && msg.offer_id && msg.peer_id) {
      const entry = this.pendingOffers.get(msg.offer_id);
      if (!entry) return;
      this.pendingOffers.delete(msg.offer_id);

      if (this.hasOpenPeer(msg.peer_id)) {
        try { entry.dc.close(); entry.pc.close(); } catch {}
        return;
      }

      try {
        const attempt = {
          remoteKey: msg.peer_id,
          pc: entry.pc,
          dc: entry.dc,
          initiator: true,
          open: false,
          createdAt: Date.now(),
          lastRxAt: Date.now(),
          discTimer: null,
          rxBuffers: new Map(),
        };
        this.attempts.add(attempt);
        this._wireAttemptChannel(attempt);
        await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
        this._replenishOfferPool();
      } catch {
        try { entry.dc.close(); entry.pc.close(); } catch {}
      }
    }
  }

  // ---- Glare-Free Channel Lifecycle ----

  _disposeAttempt(att) {
    this.attempts.delete(att);
    if (att.discTimer) { clearTimeout(att.discTimer); att.discTimer = null; }
    try { if (att.dc) att.dc.onopen = att.dc.onclose = att.dc.onmessage = att.dc.onerror = null; } catch {}
    try { att.pc.oniceconnectionstatechange = att.pc.ondatachannel = null; } catch {}
    try { att.dc?.close(); } catch {}
    try { att.pc?.close(); } catch {}
  }

  _teardownOpenPeer(remoteKey, peerObj) {
    if (peerObj.discTimer) { clearTimeout(peerObj.discTimer); peerObj.discTimer = null; }
    const wasOpen = peerObj.open;
    peerObj.open = false;
    if (this.peers.get(remoteKey) === peerObj) {
      this.peers.delete(remoteKey);
    }
    try { if (peerObj.dc) peerObj.dc.onopen = peerObj.dc.onclose = peerObj.dc.onmessage = peerObj.dc.onerror = null; } catch {}
    try { peerObj.pc.oniceconnectionstatechange = peerObj.pc.ondatachannel = null; } catch {}
    try { peerObj.dc?.close(); } catch {}
    try { peerObj.pc?.close(); } catch {}
    if (wasOpen && !this.closed) {
      this.onPeerCountChange(this.getOpenPeerCount());
      this.onPeerClose(remoteKey);
    }
  }

  _wireAttemptChannel(att) {
    const { pc, dc, remoteKey } = att;
    if (!dc) return;

    const handleOpen = () => {
      if (this.closed || att.open) return;
      this.attempts.delete(att);

      const existing = this.peers.get(remoteKey);
      if (existing && existing.open) {
        // Simultaneous dual-open tie-breaker: deterministically keep the initiator with smaller ID!
        const myId = remoteKey.startsWith('-SP') ? this.peerId : this.clientId;
        const keepInitiator = myId < remoteKey;
        if (att.initiator === keepInitiator && existing.initiator !== keepInitiator) {
          this._teardownOpenPeer(remoteKey, existing);
        } else {
          this._disposeAttempt(att);
          return;
        }
      }

      att.open = true;
      att.lastRxAt = Date.now();
      this.peers.set(remoteKey, att);

      // Dispose any other in-flight attempts for this same remoteKey
      for (const other of [...this.attempts]) {
        if (other !== att && other.remoteKey === remoteKey) {
          this._disposeAttempt(other);
        }
      }

      this.onPeerCountChange(this.getOpenPeerCount());
      this.onPeerOpen(remoteKey);
    };

    const handleClose = () => {
      if (this.attempts.has(att)) {
        this._disposeAttempt(att);
        return;
      }
      if (this.peers.get(remoteKey) === att) {
        this._teardownOpenPeer(remoteKey, att);
        if (!this.closed) {
          setTimeout(() => this.nudgeReconnect(), 500);
        }
      }
    };

    if (dc.readyState === 'open') handleOpen();
    dc.onopen = handleOpen;
    dc.onclose = handleClose;
    dc.onerror = () => {};

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        if (att.discTimer) { clearTimeout(att.discTimer); att.discTimer = null; }
      } else if (st === 'disconnected') {
        if (!att.discTimer) {
          att.discTimer = setTimeout(() => {
            att.discTimer = null;
            if (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed') {
              handleClose();
            }
          }, 3500);
        }
      } else if (st === 'failed' || st === 'closed') {
        handleClose();
      }
    };

    dc.onmessage = (ev) => {
      if (this.closed) return;
      att.lastRxAt = Date.now();
      const handleBuf = (u8) => this._handleIncomingFrame(remoteKey, att, u8);
      if (ev.data instanceof ArrayBuffer) {
        handleBuf(new Uint8Array(ev.data));
      } else if (ev.data instanceof Blob) {
        ev.data.arrayBuffer().then((ab) => handleBuf(new Uint8Array(ab)));
      }
    };
  }

  _handleIncomingFrame(remoteKey, peerObj, u8) {
    if (u8.length < 2) return;
    const flag = u8[0];
    if (flag === 0) {
      this.onMessage(remoteKey, u8.subarray(1));
      return;
    }
    if (flag === 1 && u8.length >= 9) {
      const dv = new DataView(u8.buffer, u8.byteOffset, 9);
      const msgId = dv.getUint32(1, false);
      const idx = dv.getUint16(5, false);
      const total = dv.getUint16(7, false);
      const chunk = u8.subarray(9);

      let entry = peerObj.rxBuffers.get(msgId);
      if (!entry) {
        entry = { total, parts: new Array(total), received: 0 };
        peerObj.rxBuffers.set(msgId, entry);
      }
      if (!entry.parts[idx]) {
        entry.parts[idx] = chunk;
        entry.received += 1;
      }
      if (entry.received === entry.total) {
        peerObj.rxBuffers.delete(msgId);
        let len = 0;
        for (const p of entry.parts) len += p.length;
        const full = new Uint8Array(len);
        let off = 0;
        for (const p of entry.parts) { full.set(p, off); off += p.length; }
        this.onMessage(remoteKey, full);
      }
    }
  }

  _sendToChannel(dc, bytes) {
    if (!dc || dc.readyState !== 'open') return false;
    try {
      if (bytes.length <= MAX_DC_CHUNK) {
        const frame = new Uint8Array(1 + bytes.length);
        frame[0] = 0;
        frame.set(bytes, 1);
        dc.send(frame);
        return true;
      }

      const msgId = (Math.random() * 0xffffffff) >>> 0;
      const total = Math.ceil(bytes.length / MAX_DC_CHUNK);
      for (let i = 0; i < total; i++) {
        const slice = bytes.subarray(i * MAX_DC_CHUNK, (i + 1) * MAX_DC_CHUNK);
        const frame = new Uint8Array(9 + slice.length);
        frame[0] = 1;
        const dv = new DataView(frame.buffer);
        dv.setUint32(1, msgId, false);
        dv.setUint16(5, i, false);
        dv.setUint16(7, total, false);
        frame.set(slice, 9);
        dc.send(frame);
      }
      return true;
    } catch {
      return false;
    }
  }

  broadcast(bytes) {
    let sent = 0;
    for (const peer of this.peers.values()) {
      if (peer.open && this._sendToChannel(peer.dc, bytes)) sent++;
    }
    return sent;
  }

  sendToPeer(remoteKey, bytes) {
    const peer = this.peers.get(remoteKey);
    if (!peer || !peer.open) return false;
    return this._sendToChannel(peer.dc, bytes);
  }

  getOpenPeerCount() {
    let c = 0;
    for (const p of this.peers.values()) if (p.open) c++;
    return c;
  }

  disconnect() {
    this.closed = true;
    document.removeEventListener('visibilitychange', this._onWake);
    window.removeEventListener('pageshow', this._onWake);
    window.removeEventListener('online', this._onWake);

    if (this.announceTimer) { clearInterval(this.announceTimer); this.announceTimer = null; }
    if (this.watchdogTimer) { clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
    for (const rt of this.reconnectTimers.values()) clearTimeout(rt);
    this.reconnectTimers.clear();

    for (const ws of this.sockets.values()) {
      try { ws.close(); } catch {}
    }
    this.sockets.clear();

    for (const e of this.pendingOffers.values()) {
      try { e.dc.close(); e.pc.close(); } catch {}
    }
    this.pendingOffers.clear();

    for (const e of this.directPending.values()) {
      try { e.dc.close(); e.pc.close(); } catch {}
    }
    this.directPending.clear();

    for (const att of [...this.attempts]) {
      this._disposeAttempt(att);
    }
    this.attempts.clear();

    for (const [key, p] of [...this.peers.entries()]) {
      this._teardownOpenPeer(key, p);
    }
    this.peers.clear();
    this.handledOffers.clear();
    this.onPeerCountChange(0);
  }
}
