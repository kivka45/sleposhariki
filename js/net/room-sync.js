/**
 * Dual-Transport Self-Healing Encrypted Room Sync — v3 for «Слепошарики»:
 * 1. Direct WebRTC P2P DataChannel (glare-free, dual-signaled via WebTorrent Tracker AND Port-443 Relay!)
 * 2. Port-443 Nostr Ephemeral Relay (4 relays, iOS zombie-socket killer, clock calibration!)
 * 3. Continuous Guest handshake (never gives up while Host is in Telegram/WhatsApp sending link!)
 * 4. Self-healing Shared Canvas (`opsCount` in heartbeat auto-syncs any missed strokes within 2.5s!)
 */

import { RoomCrypto } from './crypto.js?v=5';
import { P2PMesh } from './p2p-mesh.js?v=5';
import { NostrRelay } from './nostr-relay.js?v=5';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateRoomCode() {
  let code = 'S';
  for (let i = 0; i < 5; i++) {
    code += CODE_ALPHABET[(Math.random() * CODE_ALPHABET.length) | 0];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export class RoomSync {
  constructor(options = {}) {
    this.clientId = options.clientId;
    this.callbacks = options.callbacks || {};

    this.mesh = null;
    this.relay = null;
    this.crypto = null;
    this.roomCode = null;
    this.isHost = false;
    this.playerInfo = null;

    this.hostStateRev = 0;
    this.guestSeenRev = 0;
    this.expectedOtherPeers = 0;
    this.lastSyncReqAt = 0;
    this.lastOpsReqAt = 0;
    this.lastPeerRxAt = 0;

    this.heartbeatTimer = null;
    this.joinRetryTimers = [];
    this.seenOps = new Set();
    this.seenMsgIds = new Set();
    this.lastRtcOfferAt = new Map(); // remoteClientId -> ts

    // Live stroke & hint micro-batching (anti-lag)
    this.strokeBatch = new Map();
    this.strokeFlushTimer = null;
    this.hintBatch = new Map();
    this.hintFlushTimer = null;
    this.lastCursorSentAt = 0;
  }

  async createRoom(playerInfo) {
    this.disconnect();
    this.isHost = true;
    this.roomCode = generateRoomCode();
    await this._setupTransports(this.roomCode, playerInfo);
    return this.roomCode;
  }

  async joinRoom(rawCode, playerInfo) {
    this.disconnect();
    const code = normalizeRoomCode(rawCode);
    if (code.length < 4) throw new Error('Слишком короткий код комнаты');

    this.isHost = false;
    this.roomCode = code;
    await this._setupTransports(code, playerInfo);

    // Announce immediately + rapid initial bursts; heartbeat keeps retrying every 2.5s until Host replies!
    const announceJoin = () => {
      if (!this.roomCode || this.isHost || this.guestSeenRev > 0) return;
      this.sendGuestAction('hello', { player: playerInfo });
      this.sendGuestAction('sync_req', { player: playerInfo });
    };
    announceJoin();
    this._clearJoinRetries();
    for (const delay of [800, 2000]) {
      this.joinRetryTimers.push(setTimeout(announceJoin, delay));
    }
    return code;
  }

  _clearJoinRetries() {
    for (const t of this.joinRetryTimers) clearTimeout(t);
    this.joinRetryTimers = [];
  }

  setExpectedOtherPeers(count) {
    this.expectedOtherPeers = Math.max(0, Number(count) || 0);
  }

  async _setupTransports(code, playerInfo) {
    this.playerInfo = playerInfo;
    this.crypto = new RoomCrypto(code);
    this.hostStateRev = 0;
    this.guestSeenRev = 0;
    this.lastPeerRxAt = 0;
    this.seenOps.clear();
    this.seenMsgIds.clear();
    this.lastRtcOfferAt.clear();

    this.callbacks.onStatus?.('connecting', 'Подключение');

    // 1. Primary guaranteed Port-443 Relay (4 relays, iOS zombie-proof, works on LTE & Wi-Fi!)
    this.relay = new NostrRelay({
      topicHash: this.crypto.topicHash,
      onStatus: () => this._emitStatus(),
      onRelayOpen: () => this._onRelaySocketOpened(),
      onPayload: (bytes) => this._handleIncoming(null, bytes, 'relay'),
    });

    // 2. Glare-Free WebRTC P2P Mesh (signaled over BOTH Tracker AND Port-443 Relay!)
    const relayOnlyMode = typeof location !== 'undefined' && new URLSearchParams(location.search).get('transport') === 'relay';
    this.mesh = relayOnlyMode ? null : new P2PMesh({
      infoHash: this.crypto.topicHash,
      clientId: this.clientId,
      onPeerCountChange: () => this._emitStatus(),
      onPeerOpen: (remotePeerId) => this._onPeerOpen(remotePeerId),
      onPeerClose: () => this._emitStatus(),
      onMessage: (remotePeerId, bytes) => this._handleIncoming(remotePeerId, bytes, 'p2p'),
    });

    const meshPromise = this.mesh ? this.mesh.connect().catch(() => {}) : Promise.resolve();
    try {
      await this.relay.connect(5500);
    } catch {
      await meshPromise;
    }

    this._emitStatus();
    this._startHeartbeat();
  }

  _emitStatus() {
    const p2pPeers = this.mesh?.getOpenPeerCount() || 0;
    const relaysOpen = this.relay?.getOpenCount() || 0;

    if (p2pPeers > 0) {
      this.callbacks.onStatus?.('connected', `P2P (${p2pPeers}) + Relay`);
    } else if (relaysOpen > 0) {
      this.callbacks.onStatus?.('connected', `Relay 443 (${relaysOpen})`);
    } else if (this.roomCode) {
      this.callbacks.onStatus?.('reconnecting', 'Переподключение');
    } else {
      this.callbacks.onStatus?.('offline', '');
    }
  }

  _onRelaySocketOpened() {
    this._emitStatus();
    if (!this.roomCode || !this.playerInfo) return;
    if (this.isHost) {
      // Immediately announce Host state/ping whenever a relay socket opens or wakes from iOS sleep!
      const counts = this.callbacks.getLocalSyncCounts?.();
      const extra = counts && counts.oc >= 0 ? { oc: counts.oc, dc: counts.dc } : {};
      this._sendEnvelope(
        { t: 'ping', p: this.playerInfo, rev: this.hostStateRev, ...extra },
        { relayOnly: true }
      );
      this.callbacks.onHostReconnected?.();
    } else {
      // Always re-announce Guest on fresh relay socket so Host never misses us after wake-up!
      this.sendGuestAction('hello', { player: this.playerInfo });
      this.sendGuestAction('sync_req', { player: this.playerInfo });
    }
  }

  _onPeerOpen(remotePeerId) {
    this._emitStatus();
    const counts = this.callbacks.getLocalSyncCounts?.();
    const extra = counts && counts.oc >= 0 ? { oc: counts.oc, dc: counts.dc } : {};
    if (this.isHost) {
      this._sendEnvelope(
        { t: 'ping', p: this.playerInfo, rev: this.hostStateRev, ...extra },
        { p2pOnly: true, remotePeerId }
      );
      this.callbacks.onHostReconnected?.();
    } else {
      this._sendEnvelope({ t: 'act', a: 'hello', d: { player: this.playerInfo } }, { p2pOnly: true, remotePeerId });
      this._sendEnvelope({ t: 'act', a: 'sync_req', d: { player: this.playerInfo } }, { p2pOnly: true, remotePeerId });
    }
  }

  /**
   * Manual "🔄 Переподключить связь": hard-reopens all Relay sockets (kills iOS zombies) + nudges WebRTC!
   */
  forceReconnect() {
    if (!this.roomCode) return;
    this.lastRtcOfferAt.clear();
    this.relay?.forceReopenAll();
    this.mesh?.nudgeReconnect();
  }

  _startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    let beatCount = 0;
    this.heartbeatTimer = setInterval(() => {
      if (!this.roomCode || document.hidden) return;
      beatCount += 1;

      // CONTINUOUS GUEST HANDSHAKE: while Guest still hasn't received Host's state (e.g. Host was
      // in Telegram/WhatsApp sending the invite link!), keep announcing every 2.5s until synced!
      if (!this.isHost && this.guestSeenRev === 0 && this.playerInfo) {
        this.sendGuestAction('hello', { player: this.playerInfo });
        this.sendGuestAction('sync_req', { player: this.playerInfo });
        return;
      }

      const counts = this.callbacks.getLocalSyncCounts?.();
      const extra = counts && counts.oc >= 0 ? { oc: counts.oc, dc: counts.dc } : {};
      const pingPayload = this.isHost
        ? { t: 'ping', p: this.playerInfo, rev: this.hostStateRev, ...extra }
        : { t: 'ping', p: this.playerInfo, ...extra };

      const hasP2P = (this.mesh?.getOpenPeerCount() || 0) > 0;
      if (hasP2P) {
        this._sendEnvelope(pingPayload, { p2pOnly: true });
        if (beatCount % 2 === 0) this._sendEnvelope(pingPayload, { relayOnly: true });
      } else {
        if (beatCount % 2 === 0) this._sendEnvelope(pingPayload, { relayOnly: true });
      }
    }, 2500);
  }

  async _maybeInitiateRelayWebRtc(remoteClientId) {
    if (!this.mesh || !remoteClientId || !this.roomCode) return;
    if (this.clientId >= remoteClientId) return; // strictly one side initiates -> ZERO glare!
    if (this.mesh.hasOpenPeer(remoteClientId)) return;
    if (this.expectedOtherPeers > 0 && this.mesh.getOpenPeerCount() >= this.expectedOtherPeers) return;

    const now = Date.now();
    const prevTry = this.lastRtcOfferAt.get(remoteClientId) || 0;
    if (now - prevTry < 15000) return;
    this.lastRtcOfferAt.set(remoteClientId, now);

    // Give WebTorrent tracker 1.2s head-start; if still no P2P channel, signal directly over Port-443 Relay!
    setTimeout(async () => {
      if (!this.mesh || !this.roomCode) return;
      if (this.mesh.hasOpenPeer(remoteClientId)) return;
      if (this.expectedOtherPeers > 0 && this.mesh.getOpenPeerCount() >= this.expectedOtherPeers) return;
      try {
        const res = await this.mesh.createDirectOfferFor(remoteClientId);
        if (res && this.roomCode) {
          this._sendEnvelope({ t: 'rtc_offer', to: remoteClientId, oid: res.offerId, sdp: res.sdp }, { relayOnly: true });
        }
      } catch {}
    }, 1200);
  }

  _sendEnvelope(msg, { p2pOnly = false, relayOnly = false, remotePeerId = null, preferP2P = false, isBulk = false } = {}) {
    if (!this.crypto) return 0;
    const mid = `${this.clientId.slice(0, 5)}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const envelope = { ...msg, f: this.clientId, m: mid, ts: Date.now() };
    const encrypted = this.crypto.encryptJson(envelope);

    let sent = 0;
    if (!relayOnly && this.mesh) {
      if (remotePeerId) {
        if (this.mesh.sendToPeer(remotePeerId, encrypted)) sent++;
      } else {
        sent += this.mesh.broadcast(encrypted);
      }
    }

    if (p2pOnly) return sent;
    if (preferP2P && sent > 0) return sent;

    if (this.relay && this.relay.getOpenCount() > 0) {
      this.relay.broadcastBytes(encrypted, { isBulk });
      sent++;
    }
    return sent;
  }

  // ---- High-level senders ----

  broadcastHostState(stateSnapshot, bumpRev = true) {
    if (!this.isHost) return;
    if (bumpRev) this.hostStateRev += 1;
    this._sendEnvelope({ t: 'state', rev: this.hostStateRev, s: stateSnapshot });
  }

  sendGuestAction(action, data = {}) {
    this._sendEnvelope({ t: 'act', a: action, d: data });
  }

  requestOpsSync(targetId = null) {
    const now = Date.now();
    if (now - this.lastOpsReqAt < 2200) return;
    this.lastOpsReqAt = now;
    this._sendEnvelope({ t: 'ops_req', to: targetId });
  }

  sendReaction(emoji) {
    this._sendEnvelope({ t: 'react', e: emoji });
  }

  sendCursor(cursor) {
    if (!this.mesh || this.mesh.getOpenPeerCount() === 0) return;
    const now = performance.now();
    if (now - this.lastCursorSentAt < 75) return;
    this.lastCursorSentAt = now;
    this._sendEnvelope({ t: 'cur', c: cursor }, { p2pOnly: true });
  }

  queueStrokePoint(meta, nx, ny) {
    if (!this.mesh || this.mesh.getOpenPeerCount() === 0) return;
    let entry = this.strokeBatch.get(meta.opId);
    if (!entry) {
      entry = {
        opId: meta.opId,
        tool: meta.tool,
        color: meta.color,
        size: meta.size,
        alpha: meta.alpha,
        stepIndex: meta.stepIndex,
        pts: [],
      };
      this.strokeBatch.set(meta.opId, entry);
    }
    entry.pts.push(nx, ny);
    if (!this.strokeFlushTimer) {
      this.strokeFlushTimer = setTimeout(() => this._flushStrokeBatch(), 40);
    }
  }

  _flushStrokeBatch() {
    this.strokeFlushTimer = null;
    for (const batch of this.strokeBatch.values()) {
      if (batch.pts.length > 0) {
        this._sendEnvelope({ t: 'sd', b: batch }, { p2pOnly: true });
      }
    }
    this.strokeBatch.clear();
  }

  sendCommitOp(op) {
    this.strokeBatch.delete(op.opId);
    // Completed strokes go over BOTH P2P & primary 100%-delivery Port-443 Relays!
    this._sendEnvelope({ t: 'op', o: op }, { isBulk: true });
  }

  sendUndoOp(opId) {
    // Route undo over P2P (15ms) + primary 100%-delivery relays so rapid multi-Undo never stalls!
    this._sendEnvelope({ t: 'undo', id: opId }, { isBulk: true });
  }

  sendClearCanvas() {
    this._sendEnvelope({ t: 'clear' });
  }

  // ---- Leader Mode senders ----

  queueHintPoint(meta, nx, ny) {
    if (!this.mesh || this.mesh.getOpenPeerCount() === 0) return;
    let entry = this.hintBatch.get(meta.opId);
    if (!entry) {
      entry = {
        opId: meta.opId,
        tool: meta.tool,
        color: meta.color,
        size: meta.size,
        alpha: meta.alpha,
        pts: [],
      };
      this.hintBatch.set(meta.opId, entry);
    }
    entry.pts.push(nx, ny);
    if (!this.hintFlushTimer) {
      this.hintFlushTimer = setTimeout(() => {
        this.hintFlushTimer = null;
        for (const batch of this.hintBatch.values()) {
          if (batch.pts.length > 0) this._sendEnvelope({ t: 'lh_sd', b: batch }, { p2pOnly: true });
        }
        this.hintBatch.clear();
      }, 40);
    }
  }

  sendLeaderHintOp(op) {
    this.hintBatch.delete(op.opId);
    this._sendEnvelope({ t: 'lh_op', o: op }, { isBulk: true });
  }

  sendLeaderHintUndo(opId) {
    this._sendEnvelope({ t: 'lh_undo', id: opId });
  }

  sendLeaderHintClear() {
    this._sendEnvelope({ t: 'lh_clear' });
  }

  sendLeaderHintVis(visible, flashMs = 0) {
    this._sendEnvelope({ t: 'lh_vis', v: !!visible, flashMs });
  }

  sendLeaderPeek(active) {
    this._sendEnvelope({ t: 'l_peek', a: !!active });
  }

  sendLeaderAction(action, data = {}) {
    this._sendEnvelope({ t: 'l_act', a: action, d: data });
  }

  async sendBlob(kind, payloadObj, targetId = null, { forceRelay = false } = {}) {
    const p2pPeers = this.mesh?.getOpenPeerCount() || 0;
    const allOnP2P = p2pPeers > 0 && this.expectedOtherPeers > 0 && p2pPeers >= this.expectedOtherPeers;
    let approxLen = 0;
    try { approxLen = JSON.stringify(payloadObj).length; } catch {}
    const preferP2P = !forceRelay && allOnP2P && approxLen > 16000;

    this._sendEnvelope(
      { t: 'blob_msg', k: kind, to: targetId, p: payloadObj },
      { preferP2P, isBulk: approxLen > 2000 }
    );
  }

  getDiagnostics() {
    return {
      version: 'v5',
      p2pPeers: this.mesh?.getOpenPeerCount() || 0,
      lastPeerRxAt: this.lastPeerRxAt,
      relay: this.relay?.getDiagnostics() || null,
    };
  }

  // ---- Incoming message handler ----

  _handleIncoming(fromPeerId, bytes, via = 'p2p') {
    if (!this.crypto) return;
    const msg = this.crypto.decryptJson(bytes);
    if (!msg || !msg.f) return;
    if (msg.f === this.clientId) return;

    if (msg.m) {
      if (this.seenMsgIds.has(msg.m)) return;
      this.seenMsgIds.add(msg.m);
      if (this.seenMsgIds.size > 1500) {
        const first = this.seenMsgIds.values().next().value;
        this.seenMsgIds.delete(first);
      }
    }

    this.lastPeerRxAt = Date.now();

    // Relay-based WebRTC Signaling (handled right here so P2P opens even without Cloudflare!)
    if (msg.t === 'rtc_offer') {
      if (msg.to === this.clientId && this.mesh && msg.oid && msg.sdp) {
        this.mesh.handleDirectOffer(msg.f, msg.oid, msg.sdp).then((ans) => {
          if (ans && this.roomCode) {
            this._sendEnvelope({ t: 'rtc_answer', to: msg.f, oid: ans.offerId, sdp: ans.sdp }, { relayOnly: true });
          }
        });
      }
      return;
    }
    if (msg.t === 'rtc_answer') {
      if (msg.to === this.clientId && this.mesh && msg.oid && msg.sdp) {
        this.mesh.handleDirectAnswer(msg.f, msg.oid, msg.sdp);
      }
      return;
    }

    // Host relays P2P-only peer messages to other P2P guests in 3-4 player rooms
    if (
      via === 'p2p' &&
      this.isHost &&
      this.mesh &&
      this.mesh.getOpenPeerCount() > 1 &&
      ['sd', 'op', 'undo', 'clear', 'react', 'cur', 'blob_msg', 'lh_sd', 'lh_op', 'lh_undo', 'lh_clear', 'lh_vis', 'l_peek', 'l_act'].includes(msg.t)
    ) {
      for (const [pid, peer] of this.mesh.peers.entries()) {
        if (pid !== fromPeerId && peer.open) {
          this.mesh.sendToPeer(pid, bytes);
        }
      }
    }

    const from = msg.f;

    // Opportunity to upgrade Relay -> direct P2P cleanly via Relay signaling (zero glare)
    if (via === 'relay' && this.mesh && (msg.t === 'ping' || msg.t === 'state' || msg.t === 'act')) {
      this._maybeInitiateRelayWebRtc(from);
    }

    switch (msg.t) {
      case 'ping':
        this.callbacks.onPeerPing?.(from, msg.p);
        if (typeof msg.oc === 'number' && msg.oc >= 0) {
          this.callbacks.onPeerSyncCounts?.(from, msg.oc, typeof msg.dc === 'number' ? msg.dc : 0);
        }
        if (!this.isHost && typeof msg.rev === 'number' && msg.rev > this.guestSeenRev) {
          const now = Date.now();
          if (now - this.lastSyncReqAt > 1500) {
            this.lastSyncReqAt = now;
            this.sendGuestAction('sync_req', { player: this.playerInfo });
          }
        }
        break;
      case 'ops_req':
        if (!msg.to || msg.to === this.clientId) {
          this.callbacks.onOpsSyncRequest?.(from);
        }
        break;
      case 'state':
        if (!this.isHost && msg.s) {
          if (typeof msg.rev === 'number') {
            if (msg.rev < this.guestSeenRev) return;
            this.guestSeenRev = msg.rev;
          }
          this._clearJoinRetries();
          this.callbacks.onHostState?.(msg.s, from);
        }
        break;
      case 'act':
        if (this.isHost) {
          this.callbacks.onGuestAction?.(from, msg.a, msg.d || {});
        }
        break;
      case 'react':
        this.callbacks.onReaction?.(from, msg.e);
        break;
      case 'cur':
        this.callbacks.onCursor?.(from, msg.c);
        break;
      case 'sd':
        this.callbacks.onLiveStrokeDelta?.(from, msg.b);
        break;
      case 'op':
        if (msg.o?.opId && !this.seenOps.has(msg.o.opId)) {
          this.seenOps.add(msg.o.opId);
          this.callbacks.onLiveOpCommit?.(from, msg.o);
        }
        break;
      case 'undo':
        this.callbacks.onLiveOpUndo?.(from, msg.id);
        break;
      case 'clear':
        this.callbacks.onLiveClear?.(from);
        break;
      case 'blob_msg':
        if (msg.to && msg.to !== this.clientId) return;
        this.callbacks.onBlob?.(from, msg.k, msg.p);
        break;
      case 'lh_sd':
        this.callbacks.onLeaderHintDelta?.(from, msg.b);
        break;
      case 'lh_op':
        this.callbacks.onLeaderHintOp?.(from, msg.o);
        break;
      case 'lh_undo':
        this.callbacks.onLeaderHintUndo?.(from, msg.id);
        break;
      case 'lh_clear':
        this.callbacks.onLeaderHintClear?.(from);
        break;
      case 'lh_vis':
        this.callbacks.onLeaderHintVis?.(from, msg.v, msg.flashMs || 0);
        break;
      case 'l_peek':
        this.callbacks.onLeaderPeek?.(from, msg.a);
        break;
      case 'l_act':
        this.callbacks.onLeaderAction?.(from, msg.a, msg.d || {});
        break;
    }
  }

  leaveAndDisconnect() {
    if (this.roomCode && !this.isHost) {
      this.sendGuestAction('leave', {});
    }
    this.disconnect();
  }

  disconnect() {
    this._clearJoinRetries();
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.strokeFlushTimer) { clearTimeout(this.strokeFlushTimer); this.strokeFlushTimer = null; }
    if (this.hintFlushTimer) { clearTimeout(this.hintFlushTimer); this.hintFlushTimer = null; }
    this.strokeBatch.clear();
    this.hintBatch.clear();
    this.seenOps.clear();
    this.seenMsgIds.clear();
    this.lastRtcOfferAt.clear();

    if (this.mesh) { this.mesh.disconnect(); this.mesh = null; }
    if (this.relay) { this.relay.disconnect(); this.relay = null; }
    this.roomCode = null;
  }
}
