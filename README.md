# India Trader AI

Cloud-deployable NSE research and paper-trading MVP inspired by the modular workflow of [Jakeschincariol/day-trader-skill](https://github.com/Jakeschincariol/day-trader-skill). This is an independent adaptation; it does not bundle the upstream project's Claude skill source files.

## Current features
- NIFTY 500 constituent CSV loader (official Nifty Indices CSV URL) with local CSV caching.
- Intraday (5-minute) and swing (daily) technical scanner: EMA 9/21, RSI 14, ATR, relative volume, 20-bar breakout, ranked setup score.
- Candlestick chart: daily from NSE, intraday from Yahoo Finance.
- Position sizing with ₹500 default capital, 2% hard maximum risk (₹10), whole-share constraints and estimated India transaction charges.
- Risk-guarded, long-only paper trade journal stored in Cloudflare D1; no broker integration and no order placement.
- Daily EMA 9/21 historical backtest.
- HTTP Basic authentication for the web UI and API.
- Runs as a Cloudflare Worker (TypeScript) with static assets and D1. No containers.

## Run locally
Requires Node 22.18+.

```bash
npm install
printf 'APP_USERNAME=trader\nAPP_PASSWORD=pick-a-password\n' > .dev.vars
npm run dev
npm test && npm run typecheck
```

## Deploy
```bash
npx wrangler secret put APP_USERNAME
npx wrangler secret put APP_PASSWORD
npx wrangler deploy
```
Every page and API call needs HTTP Basic login. The Worker refuses all requests until both secrets are set. The D1 database in `wrangler.jsonc` belongs to one Cloudflare account; on another account, run `npx wrangler d1 create ai-ind-db` and replace `database_id`.

The Workers free plan limits outbound requests and CPU per call, so `/api/scan` returns 20 symbols per call with a `next_offset`; the web page follows it automatically.

## NIFTY 500 data
The Worker fetches the official constituent CSV from Nifty Indices (falling back to the NSE archive) and caches it in D1 for a day. If neither is reachable, the last real list is used and labelled with its date; with no cached list the scan reports an error. No symbols or prices are ever made up.

## Top gainer forecast
Ranks the NIFTY 500 for the next session and shows how such picks have done. The ranking is mostly volatility, so it finds big movers in both directions: on 2026 data its picks fell into the worst tenth of stocks more often than the best tenth and lost money on average. A cron trigger builds each day's forecast in small batches; the page can also build it on demand. Rebuild the historical record with `node scripts/forecast-record.ts <folder of NSE downloads>`.

## Market data
- **Daily** (chart, swing scan, backtest, ETF ranking): NSE's public MCP servers at `mcp.nseindia.in` — bhavcopy history, corporate actions, index history and the live quote (1–3 minute delay). Prices are adjusted here for splits and bonuses, not dividends or demergers (the app warns when a series crosses a demerger). Only share rows are used, so a few sessions can be missing. History starts around late 2021.
- **Intraday** (5 and 30 minute): the unofficial Yahoo Finance chart feed, because NSE's feeds have no intraday candles.

Neither is a real-time trading feed. When a source fails, the app says so; it does not substitute another source or made-up values.

## Risk and costs
The app enforces the lesser of (a) ₹10 gross risk by default and (b) available cash, and rejects a paper trade if quantity is zero or constraints are exceeded. The displayed Indian transaction charges are illustrative estimates, not authoritative broker quotes. Brokerage, STT, exchange charges, SEBI fees, GST, stamp duty and other applicable levies vary by broker, product and current regulation. Verify current rates and the broker contract note. The cost estimate is not a guarantee of maximum realized loss; gaps and slippage can exceed stops.

## Safety
Paper trading only. No broker credentials, order routing, leverage, short selling, derivatives or live execution are included. This is educational research software, not investment advice. A ₹500 capital base may be too small for many NSE cash-equity setups once whole-share sizing and costs are considered; the app intentionally blocks infeasible trades.

## License
This adaptation's new code is provided under MIT. The upstream repository is MIT licensed; see its original license for upstream terms.
