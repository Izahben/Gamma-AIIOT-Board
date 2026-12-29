// Live connections, on top of Cloudflare's hibernating WebSockets: the object can sleep while boards
// and phones stay connected, so an idle Gamma costs nothing.
export class BoardOffline extends Error { constructor() { super('Gamma board is offline'); } }
export class BoardTimeout extends Error { constructor() { super('The board did not answer in time'); } }
export class BoardError extends Error {}   // the board answered, but refused

const SILENT_MS = 75_000;    // boards send "ping" every 25 s; three misses means it is gone

export class Hub {
  constructor(ctx) { this.ctx = ctx; this.pending = new Map(); this.seq = Date.now() % 1e9; }

  #lastHeard(ws) {
    const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    return Math.max(auto, ws.deserializeAttachment()?.at ?? 0);
  }
  #board(id) {
    if (!id) return null;
    for (const ws of this.ctx.getWebSockets('b:' + id)) {
      if (ws.readyState === 1 && ws.deserializeAttachment()?.board === id && Date.now() - this.#lastHeard(ws) < SILENT_MS) return ws;
    }
    return null;
  }
  isOnline(id) { return this.#board(id) !== null; }

  // A reconnecting board replaces its old connection.
  dropOthers(id, keep) {
    for (const ws of this.ctx.getWebSockets('b:' + id)) {
      if (ws === keep || !ws.deserializeAttachment()?.board) continue;
      ws.serializeAttachment({ replaced: true });
      try { ws.close(4000, 'replaced'); } catch { /* already closed */ }
    }
  }

  call(id, op, args = {}, timeoutMs = 4000) {
    const ws = this.#board(id);
    if (!ws) return Promise.reject(new BoardOffline());
    const cid = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(cid); reject(new BoardTimeout()); }, timeoutMs);
      this.pending.set(cid, { board: id, resolve, reject, timer });
      try { ws.send(JSON.stringify({ t: 'cmd', id: cid, op, args, expires: Date.now() + timeoutMs })); }
      catch { clearTimeout(timer); this.pending.delete(cid); reject(new BoardOffline()); }
    });
  }
  handleReply(boardId, msg) {
    const p = this.pending.get(msg.id);
    if (!p || p.board !== boardId) return;          // a board can only answer its own commands
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.data ?? {});
    else p.reject(new BoardError(String(msg.error || 'The board rejected the command').slice(0, 200)));
  }
  boardGone(id) {
    if (this.isOnline(id)) return;
    for (const [cid, p] of this.pending) if (p.board === id) { clearTimeout(p.timer); this.pending.delete(cid); p.reject(new BoardOffline()); }
  }
  sendToBoard(id, obj) { try { this.#board(id)?.send(JSON.stringify(obj)); } catch { /* closing */ } }
  sendAudio(id, bytes) { try { this.#board(id)?.send(bytes); } catch { /* closing */ } }
  pushToUser(userId, event) {
    if (!userId) return;
    const text = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets('app')) {
      if (ws.deserializeAttachment()?.user === userId) { try { ws.send(text); } catch { /* closing */ } }
    }
  }
}
