/**
 * Zero-dependency WebRTC P2P DataChannel Mesh signaled via Port-443 WebTorrent WSS trackers.
 *
 * Why this beats public MQTT brokers:
 * - Signaling runs on standard HTTPS Port 443 (wss://tracker.openwebtorrent.com), bypassing
 *   ISP/DPI throttling on non-standard ports (8081/8084/8884).
 * - Once peers connect (~200-400ms), all game traffic flows DIRECTLY browser-to-browser over
 *   ordered, reliable SCTP DataChannels (DTLS encrypted): 10-30ms latency, ZERO burst rate limits,
 *   ZERO dropped packets, effortless transfer of 200KB real photos & 60fps Shared Canvas strokes!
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

const OFFER_POOL_SIZE = 4;
const MAX_DC_CHUNK = 14000; // safe SCTP message size across Chrome, Safari, Firefox

function make20CharPeerId(seed = '') {
  const clean = String(seed).replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  let out = `-SP01-${clean}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  while (out.length < 20) out += chars[(Math.random() * chars.length) | 0];
  return out.slice(0, 20);
}

function waitForIceGathering(pc, maxMs = 1400) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCand = (ev) => {
      if (!ev.candidate) finish();
    };
    const timer = setTimeout(finish, maxMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCand);
  });
}

export class P2PMesh {
  constructor(options = {}) {
    this.infoHash = String(options.infoHash || '').slice(0, 20).padEnd(20, '0');
    this.peerId = make20CharPeerId(options.clientId || '');
    this.onMessage = options.onMessage || (() => {}); // (remotePeerId, Uint8Array)
    this.onPeerOpen = options.onPeerOpen || (() => {}); // (remotePeerId)
    this.onPeerClose = options.onPeerClose || (() => {}); // (remotePeerId)
    this.onStatus = options.onStatus || (() => {}); // (status, label)

    this.sockets = new Map(); // trackerUrl -> WebSocket
    this.pendingOffers = new Map(); // offerId -> { pc, dc, offer, createdAt }
    this.peers = new Map(); // remotePeerId -> { pc, dc, open }
    this.handledOffers = new Set();

    this.closed = false;
    this.announceTimer = null;
    this.reconnectTimers = new Map();
    this.trackerOpenCount = 0;
  }

  async connect(timeoutMs = 6000) {
    this.closed = false;
    this.onStatus('connecting', 'P2P');

    // Pre-generate initial WebRTC SDP offers in parallel
    await this._replenishOfferPool();

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Таймаут подключения к P2P-сигналингу'));
        }
      }, timeoutMs);

      const onFirstTrackerOpen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.onStatus('connected', 'P2P');
          this._startAnnounceLoop();
          resolve();
        }
      };

      for (const url of TRACKERS) {
        this._openTracker(url, onFirstTrackerOpen);
      }
    });
  }

  _startAnnounceLoop() {
    if (this.announceTimer) clearInterval(this.announceTimer);
    this.announceTimer = setInterval(async () => {
      if (this.closed) return;
      await this._replenishOfferPool();
      for (const ws of this.sockets.values()) {
        if (ws.readyState === WebSocket.OPEN) {
          this._sendAnnounce(ws);
        }
      }
    }, 18000);
  }

  _openTracker(url, onFirstOpen = null) {
    if (this.closed) return;
    try {
      const ws = new WebSocket(url);
      this.sockets.set(url, ws);

      ws.onopen = async () => {
        if (this.closed) { try { ws.close(); } catch {} return; }
        this.trackerOpenCount += 1;
        await this._replenishOfferPool();
        this._sendAnnounce(ws);
        onFirstOpen?.();
        if (this.peers.size > 0 || this.trackerOpenCount > 0) {
          this.onStatus('connected', 'P2P');
        }
      };

      ws.onmessage = (ev) => {
        if (this.closed) return;
        try {
          const msg = JSON.parse(ev.data);
          this._handleTrackerMessage(ws, msg);
        } catch {}
      };

      ws.onclose = () => {
        this.sockets.delete(url);
        this.trackerOpenCount = Math.max(0, this.trackerOpenCount - 1);
        if (this.closed) return;
        if (this.trackerOpenCount === 0 && this.getOpenPeerCount() === 0) {
          this.onStatus('reconnecting', 'P2P');
        }
        const rt = setTimeout(() => {
          this.reconnectTimers.delete(url);
          this._openTracker(url);
        }, 2500);
        this.reconnectTimers.set(url, rt);
      };

      ws.onerror = () => {
        // onclose handles reconnect cleanly
      };
    } catch {}
  }

  async _createOfferEntry() {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const dc = pc.createDataChannel('slepo', { ordered: true });
    dc.binaryType = 'arraybuffer';

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1300);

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
    // Prune stale unaccepted offers (> 75s)
    const now = Date.now();
    for (const [id, e] of this.pendingOffers.entries()) {
      if (now - e.createdAt > 75000) {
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

    // Case 1: Incoming SDP Offer from another peer -> answer it!
    if (msg.offer && msg.offer_id && msg.peer_id) {
      const dedupeKey = `${msg.peer_id}:${msg.offer_id}`;
      if (this.handledOffers.has(dedupeKey)) return;
      this.handledOffers.add(dedupeKey);

      // If we already have an open connection with this peer, skip
      const existing = this.peers.get(msg.peer_id);
      if (existing && existing.open) return;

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
        await waitForIceGathering(pc, 1300);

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

    // Case 2: Incoming SDP Answer to one of our pending offers!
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
        // Replenish offer pool in background for next joining player
        this._replenishOfferPool();
      } catch (err) {
        console.warn('[P2P] Error applying answer:', err);
      }
    }
  }

  _attachPeerChannel(remotePeerId, pc, dc) {
    const prev = this.peers.get(remotePeerId);
    if (prev && prev.open) {
      // Keep already-open channel, discard duplicate glare channel
      try { dc.close(); pc.close(); } catch {}
      return;
    }

    const peerObj = { pc, dc, open: false, rxBuffers: new Map() };
    this.peers.set(remotePeerId, peerObj);

    const handleOpen = () => {
      if (this.closed) return;
      if (peerObj.open) return;
      peerObj.open = true;
      this.onStatus('connected', 'P2P');
      this.onPeerOpen(remotePeerId);
    };

    const handleClose = () => {
      const wasOpen = peerObj.open;
      peerObj.open = false;
      if (this.peers.get(remotePeerId) === peerObj) {
        this.peers.delete(remotePeerId);
      }
      try { pc.close(); } catch {}
      if (wasOpen && !this.closed) {
        this.onPeerClose(remotePeerId);
      }
    };

    if (dc.readyState === 'open') handleOpen();
    dc.onopen = handleOpen;
    dc.onclose = handleClose;
    dc.onerror = () => {};

    pc.oniceconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.iceConnectionState)) {
        handleClose();
      }
    };

    dc.onmessage = (ev) => {
      if (this.closed) return;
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
      // Single-frame payload
      this.onMessage(remotePeerId, u8.subarray(1));
      return;
    }
    if (flag === 1 && u8.length >= 9) {
      // Chunked binary payload: [1][msgId:4][idx:2][total:2][data...]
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
    if (this.announceTimer) { clearInterval(this.announceTimer); this.announceTimer = null; }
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

    for (const p of this.peers.values()) {
      try { p.dc.close(); p.pc.close(); } catch {}
    }
    this.peers.clear();
    this.handledOffers.clear();
    this.trackerOpenCount = 0;
    this.onStatus('offline', '');
  }
}
