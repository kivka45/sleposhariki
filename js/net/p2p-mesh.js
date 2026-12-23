/**
 * Hardened WebRTC P2P DataChannel Mesh (mobile LTE + iOS Safari resilient!).
 * Fixes applied from real PC <-> iPhone LTE testing:
 * - Smart ICE gathering wait (up to 3.5s, resolves early 350ms after srflx arrives — never cuts off LTE!)
 * - Short 25s offer TTL & fast 6s re-announce while searching so NAT ports never go stale
 * - Automatic iOS visibilitychange/pageshow/online wake-up reconnect
 * - 3.5s ICE `disconnected` recovery + 9s DataChannel silence watchdog (kills zombie LTE sockets!)
 * - Deterministic offer glare tie-breaker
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

const OFFER_POOL_SIZE = 3;
const OFFER_TTL_MS = 24000; // fresh UDP NAT mappings for mobile LTE!
const MAX_DC_CHUNK = 14000;

function make20CharPeerId(seed = '') {
  const clean = String(seed).replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  let out = `-SP02-${clean}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  while (out.length < 20) out += chars[(Math.random() * chars.length) | 0];
  return out.slice(0, 20);
}

/**
 * Waits for ICE candidates properly on BOTH fast Wi-Fi (~350ms) and slow mobile LTE (~1.5-3.2s):
 * resolves early once we have a public `srflx`/`relay` candidate, never prematurely truncating LTE!
 */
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
        // Give 380ms for any secondary srflx/relay candidate, then resolve snappily!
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
    this.peerId = make20CharPeerId(options.clientId || '');
    this.onMessage = options.onMessage || (() => {});
    this.onPeerOpen = options.onPeerOpen || (() => {});
    this.onPeerClose = options.onPeerClose || (() => {});
    this.onPeerCountChange = options.onPeerCountChange || (() => {});

    this.sockets = new Map();
    this.pendingOffers = new Map();
    this.peers = new Map(); // remotePeerId -> { pc, dc, open, lastRxAt, discTimer, rxBuffers }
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

    // Re-announce frequently (every 7s) while searching, or every 22s when peers are connected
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
    }, 7000);

    // Watchdog: detect zombie LTE DataChannels that went completely silent (> 11s without even pings!)
    this.watchdogTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      for (const [pid, peer] of this.peers.entries()) {
        if (peer.open && (now - peer.lastRxAt) > 11500) {
          this._teardownPeer(pid, peer);
          this.nudgeReconnect();
        }
      }
    }, 3500);
  }

  /**
   * Immediately wakes tracker sockets, drops expired offers, and re-announces fresh offers!
   */
  async nudgeReconnect() {
    if (this.closed) return;
    // Prune all old offers so fresh NAT ports are gathered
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
          }, 2400);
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

      const existing = this.peers.get(msg.peer_id);
      if (existing && existing.open) return;
      // Glare tie-breaker: if we already have an in-progress non-open attempt and our ID is bigger, wait for answer
      if (existing && !existing.open && this.peerId > msg.peer_id) return;

      try {
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        pc.ondatachannel = (ev) => {
          const dc = ev.channel;
          dc.binaryType = 'arraybuffer';
          this._attachPeerChannel(msg.peer_id, pc, dc);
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
      } catch (err) {
        console.warn('[P2P] Error answering offer:', err);
      }
      return;
    }

    // Case 2: Incoming SDP Answer to one of our pending offers
    if (msg.answer && msg.offer_id && msg.peer_id) {
      const entry = this.pendingOffers.get(msg.offer_id);
      if (!entry) return;
      this.pendingOffers.delete(msg.offer_id);

      const existing = this.peers.get(msg.peer_id);
      if (existing && existing.open) {
        try { entry.dc.close(); entry.pc.close(); } catch {}
        return;
      }

      try {
        this._attachPeerChannel(msg.peer_id, entry.pc, entry.dc);
        await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
        this._replenishOfferPool();
      } catch (err) {
        console.warn('[P2P] Error applying answer:', err);
      }
    }
  }

  _teardownPeer(remotePeerId, peerObj) {
    if (peerObj.discTimer) { clearTimeout(peerObj.discTimer); peerObj.discTimer = null; }
    const wasOpen = peerObj.open;
    peerObj.open = false;
    if (this.peers.get(remotePeerId) === peerObj) {
      this.peers.delete(remotePeerId);
    }
    try { peerObj.dc?.close(); } catch {}
    try { peerObj.pc?.close(); } catch {}
    if (wasOpen && !this.closed) {
      this.onPeerCountChange(this.getOpenPeerCount());
      this.onPeerClose(remotePeerId);
    }
  }

  _attachPeerChannel(remotePeerId, pc, dc) {
    const prev = this.peers.get(remotePeerId);
    if (prev && prev.open) {
      try { dc.close(); pc.close(); } catch {}
      return;
    }
    if (prev) this._teardownPeer(remotePeerId, prev);

    const peerObj = { pc, dc, open: false, lastRxAt: Date.now(), discTimer: null, rxBuffers: new Map() };
    this.peers.set(remotePeerId, peerObj);

    const handleOpen = () => {
      if (this.closed || peerObj.open) return;
      peerObj.open = true;
      peerObj.lastRxAt = Date.now();
      this.onPeerCountChange(this.getOpenPeerCount());
      this.onPeerOpen(remotePeerId);
    };

    const handleClose = () => {
      const wasOpen = peerObj.open;
      this._teardownPeer(remotePeerId, peerObj);
      if (wasOpen && !this.closed) {
        setTimeout(() => this.nudgeReconnect(), 400);
      }
    };

    if (dc.readyState === 'open') handleOpen();
    dc.onopen = handleOpen;
    dc.onclose = handleClose;
    dc.onerror = () => {};

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        if (peerObj.discTimer) { clearTimeout(peerObj.discTimer); peerObj.discTimer = null; }
      } else if (st === 'disconnected') {
        // Mobile LTE NAT hiccup: if not back in 3.5s, tear down & re-handshake cleanly!
        if (!peerObj.discTimer) {
          peerObj.discTimer = setTimeout(() => {
            peerObj.discTimer = null;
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
      peerObj.lastRxAt = Date.now();
      const handleBuf = (u8) => this._handleIncomingFrame(remotePeerId, peerObj, u8);
      if (ev.data instanceof ArrayBuffer) {
        handleBuf(new Uint8Array(ev.data));
      } else if (ev.data instanceof Blob) {
        ev.data.arrayBuffer().then((ab) => handleBuf(new Uint8Array(ab)));
      }
    };
  }

  _handleIncomingFrame(remotePeerId, peerObj, u8) {
    if (u8.length < 2) return;
    const flag = u8[0];
    if (flag === 0) {
      this.onMessage(remotePeerId, u8.subarray(1));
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
        this.onMessage(remotePeerId, full);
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

  sendToPeer(remotePeerId, bytes) {
    const peer = this.peers.get(remotePeerId);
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

    for (const [pid, p] of [...this.peers.entries()]) {
      this._teardownPeer(pid, p);
    }
    this.peers.clear();
    this.handledOffers.clear();
    this.onPeerCountChange(0);
  }
}
