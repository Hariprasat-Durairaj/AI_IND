// Rebuilds src/forecast-record.json: how the fixed model did on sessions after its training years.
// Usage: node scripts/forecast-record.ts <folder of {symbol, rows, actions} JSON files from the NSE feed>
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { features, pickTop, score, type Row, type Session } from "../src/forecast.ts";
import { adjust, mergeRows } from "../src/nse.ts";

const FIRST_TEST_DAY = "2026-01-01";
const byDate = new Map<string, Row[]>();
for (const file of readdirSync(process.argv[2])) {
  const { symbol, rows, actions } = JSON.parse(readFileSync(`${process.argv[2]}/${file}`, "utf8"));
  const all = features(symbol, adjust(mergeRows([rows]), actions));
  for (const row of all) if (row.date >= FIRST_TEST_DAY) (byDate.get(row.date) ?? byDate.set(row.date, []).get(row.date)!).push(row);
}
const dates = [...byDate.keys()].sort();
const sessions: Session[] = dates.slice(0, -1).map((date, i) => {
  const next = byDate.get(dates[i + 1])!.filter((r) => r.prev_date === date);
  return { date, picks: pickTop(byDate.get(date)!), next };
}).filter((s) => s.next.length >= 300);
const months = [...new Set(sessions.map((s) => s.date.slice(0, 7)))].map((month) => {
  const m = score(sessions.filter((s) => s.date.startsWith(month)))!;
  return { month, sessions: m.sessions, in_top_tenth_pct: m.in_top_tenth_pct, in_bottom_tenth_pct: m.in_bottom_tenth_pct, avg_return_pct: m.avg_return_pct };
});
const record = { from: sessions[0].date, to: sessions.at(-1)!.date, ...score(sessions)!, months };
writeFileSync(new URL("../src/forecast-record.json", import.meta.url), JSON.stringify(record, null, 1) + "\n");
console.log({ ...record, months: months.length });
