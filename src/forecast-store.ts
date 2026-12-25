import record from "./forecast-record.json";
import { combine, features, pickTop, score, type Row } from "./forecast.ts";
import { callTool, dailyHistory } from "./nse.ts";
import { round } from "./round.ts";
import { getUniverse } from "./universe.ts";

const BATCH = 15; // 2 NSE requests a symbol, within the 50-request limit of one invocation
const COMPLETE = 0.95;

async function schema(db: D1Database) {
  await db.prepare("CREATE TABLE IF NOT EXISTS forecast_scores (date TEXT PRIMARY KEY, result TEXT NOT NULL)").run();
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS forecast_rows (date TEXT NOT NULL, symbol TEXT NOT NULL, prev_date TEXT,
        close REAL, range REAL, volume REAL, ret REAL, open_to_close REAL, built_at TEXT NOT NULL,
        PRIMARY KEY (date, symbol))`
    )
    .run();
}

/** Collects the latest published session for a few more stocks. Safe to call repeatedly. */
export async function buildStep(db: D1Database) {
  await schema(db);
  const date: string = (await callTool("history", "get_cache_status", {})).cache_to;
  if (!date) throw new Error("NSE did not say which session it last published");
  const { symbols } = await getUniverse(db);
  if (!symbols.length) throw new Error("NIFTY 500 list is unavailable");
  const have = new Set(
    (await db.prepare("SELECT symbol FROM forecast_rows WHERE date = ?").bind(date).all<{ symbol: string }>()).results.map(
      (r) => r.symbol
    )
  );
  const pending = symbols.filter((s) => !have.has(s));
  // Random order, so a stock that keeps failing cannot hold up the rest.
  const batch = pending.sort(() => Math.random() - 0.5).slice(0, BATCH);
  const builtAt = new Date().toISOString();
  let added = 0;
  const failures: string[] = [];
  const insert = db.prepare("INSERT OR IGNORE INTO forecast_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const writes = await Promise.all(
    batch.map(async (symbol) => {
      try {
        const { candles } = await dailyHistory(db, symbol, 3, false);
        const row = features(symbol, candles).find((r) => r.date === date);
        added++;
        return insert.bind(date, symbol, row?.prev_date ?? null, row?.close ?? null, row?.range ?? null,
          row?.volume ?? null, row?.ret ?? null, row?.open_to_close ?? null, builtAt);
      } catch (e) {
        failures.push(`${symbol}: ${(e as Error).message}`);
        return null;
      }
    })
  );
  const statements = writes.filter((w) => w !== null);
  if (statements.length) await db.batch(statements);
  const done = have.size + added;
  const ready = done >= symbols.length * COMPLETE;
  if (ready) await scorePrevious(db, date);
  return { date, done, total: symbols.length, ready, failures };
}

type Stored = Row & { built_at: string };

async function load(db: D1Database, date: string) {
  return (await db.prepare("SELECT * FROM forecast_rows WHERE date = ? AND ret IS NOT NULL").bind(date).all<Stored>()).results;
}

/**
 * Scores the forecast made the session before `date`, once. It counts only if every stock behind it
 * was stored before that session opened, so nothing built afterwards can flatter the record.
 */
async function scorePrevious(db: D1Database, date: string) {
  const previous = await db
    .prepare("SELECT MAX(date) AS date FROM forecast_rows WHERE date < ?")
    .bind(date)
    .first<{ date: string | null }>();
  if (!previous?.date) return;
  if (await db.prepare("SELECT 1 FROM forecast_scores WHERE date = ?").bind(previous.date).first()) return;
  const before = await load(db, previous.date);
  const opened = Date.parse(`${date}T03:45:00Z`);
  if (!before.length || before.some((r) => Date.parse(r.built_at) >= opened)) return;
  const next = (await load(db, date)).filter((r) => r.prev_date === previous.date);
  if (next.length < before.length / 2) return; // a session was missed in between
  const result = score([{ date: previous.date, picks: pickTop(before), next }]);
  if (result)
    await db.prepare("INSERT OR IGNORE INTO forecast_scores VALUES (?, ?)").bind(previous.date, JSON.stringify(result)).run();
}

export async function readForecast(db: D1Database) {
  await schema(db);
  const total = (await getUniverse(db)).symbols.length;
  const latest = await db
    .prepare("SELECT date FROM forecast_rows GROUP BY date HAVING COUNT(*) >= ? ORDER BY date DESC LIMIT 1")
    .bind(Math.max(1, Math.ceil(total * COMPLETE)))
    .first<{ date: string }>();
  const scores = (await db.prepare("SELECT result FROM forecast_scores").all<{ result: string }>()).results.map((r) =>
    JSON.parse(r.result)
  );
  return {
    date: latest?.date ?? null,
    picks: latest
      ? pickTop(await load(db, latest.date)).map((r) => ({
          symbol: r.symbol,
          close: round(r.close),
          day_change_pct: round(r.ret * 100),
          daily_range_pct: round(r.range! * 100),
          volume_ratio: round(Math.exp(r.volume!)),
        }))
      : [],
    backtest: record,
    live: combine(scores),
  };
}
