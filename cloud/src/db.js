// Durable Object SQLite behind a tiny prepare/get/all/run interface.
export function openDb(storage) {
  const { sql } = storage;
  const db = {
    prepare: (q) => ({
      get: (...a) => sql.exec(q, ...a).toArray()[0],
      all: (...a) => sql.exec(q, ...a).toArray(),
      run: (...a) => { const c = sql.exec(q, ...a); c.toArray(); return { changes: c.rowsWritten }; },
    }),
    tx: (fn) => storage.transactionSync(fn),
  };
  sql.exec(`
    -- A board is a physical Gamma. owner_id is the Supabase user id once it is linked.
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT, secret_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL, paired_at INTEGER, last_seen INTEGER, fw TEXT);
    CREATE INDEX IF NOT EXISTS boards_owner ON boards (owner_id);
    -- One live pairing code per unlinked board. Only the hash is stored.
    CREATE TABLE IF NOT EXISTS pairings (
      board_id TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE, code_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL);
    -- Last state each board reported, shown while it is off.
    CREATE TABLE IF NOT EXISTS board_state (
      board_id TEXT PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    -- One conversation per board, shared by the phone and the board itself.
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user','assistant')), source TEXT NOT NULL CHECK (source IN ('app','board')),
      content TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_board ON messages (board_id, id);
    -- Model and tool calls, with redacted details.
    CREATE TABLE IF NOT EXISTS traces (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, name TEXT NOT NULL, detail TEXT NOT NULL, ms INTEGER);
    CREATE INDEX IF NOT EXISTS traces_board ON traces (board_id, id);
    -- Rate limits survive the object going to sleep.
    CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset INTEGER NOT NULL);
  `);
  return db;
}

export function createLimiter(db) {
  const get = db.prepare('SELECT count, reset FROM limits WHERE key = ?');
  const start = db.prepare('INSERT INTO limits VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset = excluded.reset');
  const bump = db.prepare('UPDATE limits SET count = count + 1 WHERE key = ?');
  const sweep = db.prepare('DELETE FROM limits WHERE reset < ?');
  let lastSweep = 0;
  return function allow(key, max, windowMs) {
    const t = Date.now();
    if (t - lastSweep > 3_600_000) { sweep.run(t); lastSweep = t; }
    const e = get.get(key);
    if (!e || t >= e.reset) { start.run(key, t + windowMs); return true; }
    if (e.count >= max) return false;
    bump.run(key);
    return true;
  };
}
