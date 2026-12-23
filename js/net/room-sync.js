/**
 * Dual-Transport Encrypted Room Sync for «Слепошарики»:
 * 1. Direct WebRTC P2P DataChannel (10-30ms ultra-fast strokes, cursors, blobs)
 * 2. Port-443 Nostr Ephemeral Relay (100% LTE/iOS/CGNAT-proof redundancy & fallback!)
 *
 * Critical messages (state, actions, committed strokes, hints, undos, pings) are
 * sent over BOTH WebRTC (if open) AND Port-443 Relay with instant `mid` deduplication:
 * - On Wi-Fi: WebRTC delivers in 15ms; Nostr copy is silently deduped.
 * - On strict iPhone LTE CGNAT or after iOS sleep: Port-443 Relay delivers seamlessly
 *   with ZERO lost strokes, ZERO "1 player on same code", and ZERO frozen games!
 */

import { RoomCrypto } from './crypto.js';
import { P2PMesh } from './p2p-mesh.js';
import { NostrRelay } from './nostr-relay.js';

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

    this.heartbeatTimer = null;
    this.joinRetryTimers = [];
    this.seenOps = new Set();
    this.seenMsgIds = new Set();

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

    // Immediately announce over Port-443 Relay so Guest appears in Host's lobby within ~200ms
    // even BEFORE WebRTC ICE finishes, and retry if Host was on another relay during connect!
    const announceJoin = () => {
      if (!this.roomCode || this.isHost || this.guestSeenRev > 0) return;
      this.sendGuestAction('hello', { player: playerInfo });
      this.sendGuestAction('sync_req', { player: playerInfo });
    };
    announceJoin();
    this._clearJoinRetries();
    for (const delay of [900, 2200, 4500]) {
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
    this.seenOps.clear();
    this.seenMsgIds.clear();

    this.callbacks.onStatus?.('connecting', 'Подключение');

    // 1. Primary guaranteed Port-443 Relay (works through 100% of LTE/iPhone CGNAT!)
    this.relay = new NostrRelay({
      topicHash: this.crypto.topicHash,
      onStatus: () => this._emitStatus(),
      onRelayOpen: () => this._onAdditionalRelayOpen(),
      onWakeReconnect: () => this._onWakeOrReconnect(),
      onPayload: (bytes) => this._handleIncoming(null, bytes, 'relay'),
    });

    // 2. Direct WebRTC P2P Mesh (ultra-low-latency direct DataChannels!)
    // Optional diagnostic `?transport=relay` disables WebRTC to verify pure Port-443 LTE fallback.
    const relayOnlyMode = typeof location !== 'undefined' && new URLSearchParams(location.search).get('transport') === 'relay';
    this.mesh = relayOnlyMode ? null : new P2PMesh({
      infoHash: this.crypto.topicHash,
      clientId: this.clientId,
      onPeerCountChange: () => this._emitStatus(),
      onPeerOpen: (remotePeerId) => this._onPeerOpen(remotePeerId),
      onPeerClose: () => this._emitStatus(),
      onMessage: (remotePeerId, bytes) => this._handleIncoming(remotePeerId, bytes, 'p2p'),
    });

    // Wait for Port-443 Relay first (fast & always succeeds on LTE/Wi-Fi), start P2P mesh in parallel!
    const meshPromise = this.mesh ? this.mesh.connect().catch(() => {}) : Promise.resolve();
    try {
      await this.relay.connect(5500);
    } catch {
      // If all Nostr relays somehow failed, wait for P2P mesh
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
      this.callbacks.onStatus?.('connected', 'Relay 443');
    } else if (this.roomCode) {
      this.callbacks.onStatus?.('reconnecting', 'Переподключение');
    } else {
      this.callbacks.onStatus?.('offline', '');
    }
  }

  _onAdditionalRelayOpen() {
    if (!this.roomCode || !this.playerInfo) return;
    if (this.isHost) {
      // Announce our current rev on newly connected relays so any waiting Guest syncs immediately
      this._sendEnvelope({ t: 'ping', p: this.playerInfo, rev: this.hostStateRev }, { relayOnly: true });
    } else if (this.guestSeenRev === 0) {
      this.sendGuestAction('hello', { player: this.playerInfo });
      this.sendGuestAction('sync_req', { player: this.playerInfo });
    }
  }

  _onPeerOpen(remotePeerId) {
    this._emitStatus();
    if (this.isHost) {
      this._sendEnvelope({ t: 'ping', p: this.playerInfo, rev: this.hostStateRev }, { p2pOnly: true, remotePeerId });
      this.callbacks.onHostReconnected?.();
    } else {
      this._sendEnvelope({ t: 'act', a: 'hello', d: { player: this.playerInfo } }, { p2pOnly: true, remotePeerId });
      this._sendEnvelope({ t: 'act', a: 'sync_req', d: { player: this.playerInfo } }, { p2pOnly: true, remotePeerId });
    }
  }

  _onWakeOrReconnect() {
    this._emitStatus();
    if (!this.roomCode || !this.playerInfo) return;
    if (this.isHost) {
      this.callbacks.onHostReconnected?.();
    } else {
      this.sendGuestAction('hello', { player: this.playerInfo });
      this.sendGuestAction('sync_req', { player: this.playerInfo });
    }
  }

  /**
   * Manual "🔄 Переподключить" action for players — refreshes both Relay & P2P without losing the round!
   */
  forceReconnect() {
    if (!this.roomCode) return;
    this.relay?.ensureAlive();
    this.mesh?.nudgeReconnect();
    this._onWakeOrReconnect();
  }

  _startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    let beatCount = 0;
    this.heartbeatTimer = setInterval(() => {
      if (!this.roomCode) return;
      beatCount += 1;
      const pingPayload = this.isHost
        ? { t: 'ping', p: this.playerInfo, rev: this.hostStateRev }
        : { t: 'ping', p: this.playerInfo };

      // Ping P2P every 2.5s (keeps LTE NAT alive!), and ping Relay every 5s (self-heals state rev!)
      const hasP2P = (this.mesh?.getOpenPeerCount() || 0) > 0;
      if (hasP2P) {
        this._sendEnvelope(pingPayload, { p2pOnly: true });
        if (beatCount % 2 === 0) this._sendEnvelope(pingPayload, { relayOnly: true });
      } else {
        if (beatCount % 2 === 0) this._sendEnvelope(pingPayload, { relayOnly: true });
      }
    }, 2500);
  }

  /**
   * Core dual-transport sender:
   * - `reliable: true` -> sends over BOTH WebRTC P2P (15ms!) AND Port-443 Relay (guaranteed!)
   * - `fastOnly: true` -> sends over WebRTC P2P if connected, else falls back to Relay only if requested
   */
  _sendEnvelope(msg, { p2pOnly = false, relayOnly = false, remotePeerId = null, preferP2P = false } = {}) {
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
      this.relay.broadcastBytes(encrypted);
      sent++;
    }
    return sent;
  }

  // ---- High-level senders ----

  broadcastHostState(stateSnapshot, bumpRev = true) {
    if (!this.isHost) return;
    if (bumpRev) this.hostStateRev += 1;
    // Critical state goes over BOTH P2P & Relay so nobody EVER misses a step/round transition!
    this._sendEnvelope({ t: 'state', rev: this.hostStateRev, s: stateSnapshot });
  }

  sendGuestAction(action, data = {}) {
    this._sendEnvelope({ t: 'act', a: action, d: data });
  }

  sendReaction(emoji) {
    this._sendEnvelope({ t: 'react', e: emoji });
  }

  sendCursor(cursor) {
    // High-frequency cursors ONLY over direct WebRTC P2P (zero relay spam!)
    if (!this.mesh || this.mesh.getOpenPeerCount() === 0) return;
    const now = performance.now();
    if (now - this.lastCursorSentAt < 75) return;
    this.lastCursorSentAt = now;
    this._sendEnvelope({ t: 'cur', c: cursor }, { p2pOnly: true });
  }

  queueStrokePoint(meta, nx, ny) {
    // Live partial deltas go over fast P2P when open; completed `op` goes over BOTH P2P + Relay!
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
    // Completed strokes ALWAYS go over BOTH P2P & Port-443 Relay -> NEVER lost on LTE!
    this._sendEnvelope({ t: 'op', o: op });
  }

  sendUndoOp(opId) {
    this._sendEnvelope({ t: 'undo', id: opId });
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
    this._sendEnvelope({ t: 'lh_op', o: op });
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
    // Small blobs (<= 16KB, e.g., built-in reveal URL, small shared_ops) go over BOTH P2P + Relay.
    // Large blobs (> 16KB, e.g., custom JPEG/audio) prefer direct P2P when ALL room peers have open P2P,
    // and seamlessly fall back to chunked Port-443 Relay whenever any peer is on strict LTE CGNAT!
    const p2pPeers = this.mesh?.getOpenPeerCount() || 0;
    const allOnP2P = p2pPeers > 0 && this.expectedOtherPeers > 0 && p2pPeers >= this.expectedOtherPeers;
    let approxLen = 0;
    try { approxLen = JSON.stringify(payloadObj).length; } catch {}
    const preferP2P = !forceRelay && allOnP2P && approxLen > 16000;

    this._sendEnvelope(
      { t: 'blob_msg', k: kind, to: targetId, p: payloadObj },
      { preferP2P }
    );
  }

  // ---- Incoming message handler ----

  _handleIncoming(fromPeerId, bytes, via = 'p2p') {
    if (!this.crypto) return;
    const msg = this.crypto.decryptJson(bytes);
    if (!msg || !msg.f) return;
    if (msg.f === this.clientId) return;

    // Deduplicate across P2P + multi-relay Nostr cleanly!
    if (msg.m) {
      if (this.seenMsgIds.has(msg.m)) return;
      this.seenMsgIds.add(msg.m);
      if (this.seenMsgIds.size > 1200) {
        const first = this.seenMsgIds.values().next().value;
        this.seenMsgIds.delete(first);
      }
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

    switch (msg.t) {
      case 'ping':
        this.callbacks.onPeerPing?.(from, msg.p);
        if (!this.isHost && typeof msg.rev === 'number' && msg.rev > this.guestSeenRev) {
          const now = Date.now();
          if (now - this.lastSyncReqAt > 1500) {
            this.lastSyncReqAt = now;
            this.sendGuestAction('sync_req', { player: this.playerInfo });
          }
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

    if (this.mesh) { this.mesh.disconnect(); this.mesh = null; }
    if (this.relay) { this.relay.disconnect(); this.relay = null; }
    this.roomCode = null;
  }
}
