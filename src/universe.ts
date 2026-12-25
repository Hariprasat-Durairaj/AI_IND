const SOURCES = [
  "https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv",
  "https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv",
];
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function splitCsvLine(line: string): string[] {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) =>
    (m[1]?.replaceAll('""', '"') ?? m[2] ?? "").trim()
  );
}

export function parseSymbols(csv: string): string[] {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  const col = splitCsvLine(lines[0] ?? "").findIndex((h) => h.toLowerCase() === "symbol");
  if (col < 0) throw new Error("CSV has no Symbol column");
  const symbols = [...new Set(lines.slice(1).map((l) => splitCsvLine(l)[col]).filter(Boolean))].sort();
  if (symbols.length < 400) throw new Error("Unexpectedly small NIFTY 500 list");
  return symbols;
}

/** The official list, kept in D1 for a day. If a refresh fails, the last real list is used and labelled. */
export async function getUniverse(db: D1Database): Promise<{ symbols: string[]; source: string }> {
  await db
    .prepare("CREATE TABLE IF NOT EXISTS universe_cache (id INTEGER PRIMARY KEY CHECK (id = 1), symbols TEXT NOT NULL, fetched_at TEXT NOT NULL)")
    .run();
  const cached = await db
    .prepare("SELECT symbols, fetched_at FROM universe_cache WHERE id = 1")
    .first<{ symbols: string; fetched_at: string }>();
  if (cached && Date.now() - Date.parse(cached.fetched_at) < MAX_AGE_MS) {
    return { symbols: JSON.parse(cached.symbols), source: "Nifty Indices constituent CSV" };
  }

  const failures: string[] = [];
  for (const url of SOURCES) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const symbols = parseSymbols(await res.text());
      await db
        .prepare("INSERT OR REPLACE INTO universe_cache (id, symbols, fetched_at) VALUES (1, ?, ?)")
        .bind(JSON.stringify(symbols), new Date().toISOString())
        .run();
      return { symbols, source: "Nifty Indices constituent CSV" };
    } catch (e) {
      failures.push(`${new URL(url).hostname}: ${(e as Error).message}`);
    }
  }
  if (cached) {
    return {
      symbols: JSON.parse(cached.symbols),
      source: `Nifty Indices constituent CSV (last refreshed ${cached.fetched_at})`,
    };
  }
  return { symbols: [], source: `Universe unavailable: ${failures.join("; ")}` };
}
