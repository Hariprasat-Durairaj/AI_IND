import { round } from "./round.ts";

async function ensureSchema(db: D1Database) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS paper_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, side TEXT NOT NULL,
        quantity INTEGER NOT NULL, entry REAL NOT NULL, stop REAL, target REAL,
        status TEXT NOT NULL DEFAULT 'OPEN', opened_at TEXT NOT NULL, closed_at TEXT,
        exit REAL, pnl REAL DEFAULT 0, notes TEXT DEFAULT ''
      )`
    )
    .run();
}

export async function listTrades(db: D1Database) {
  await ensureSchema(db);
  return (await db.prepare("SELECT * FROM paper_trades ORDER BY id DESC").all()).results;
}

export async function insertTrade(
  db: D1Database,
  t: { symbol: string; quantity: number; entry: number; stop: number; target: number; notes: string }
): Promise<number> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `INSERT INTO paper_trades (symbol, side, quantity, entry, stop, target, status, opened_at, notes)
       VALUES (?, 'BUY', ?, ?, ?, ?, 'OPEN', ?, ?)`
    )
    .bind(t.symbol, t.quantity, t.entry, t.stop, t.target, new Date().toISOString(), t.notes)
    .run();
  return res.meta.last_row_id;
}

/** Returns the gross P&L, or null when there is no such open trade. */
export async function closeTrade(db: D1Database, id: number, exit: number): Promise<number | null> {
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT entry, quantity FROM paper_trades WHERE id = ? AND status = 'OPEN'")
    .bind(id)
    .first<{ entry: number; quantity: number }>();
  if (!row) return null;
  const pnl = round((exit - row.entry) * row.quantity);
  const res = await db
    .prepare("UPDATE paper_trades SET status = 'CLOSED', exit = ?, closed_at = ?, pnl = ? WHERE id = ? AND status = 'OPEN'")
    .bind(exit, new Date().toISOString(), pnl, id)
    .run();
  return res.meta.changes ? pnl : null;
}
