# India Trader AI

Cloud-deployable NSE research and paper-trading MVP inspired by the modular workflow of [Jakeschincariol/day-trader-skill](https://github.com/Jakeschincariol/day-trader-skill). This is an independent adaptation; it does not bundle the upstream project's Claude skill source files.

## Current features
- NIFTY 500 constituent CSV loader (official Nifty Indices CSV URL) with local CSV caching.
- Intraday (5-minute) and swing (daily) technical scanner: EMA 9/21, RSI 14, ATR, relative volume, 20-bar breakout, ranked setup score.
- Candlestick chart and quote history through yfinance.
- Position sizing with ₹500 default capital, 2% hard maximum risk (₹10), whole-share constraints and estimated India transaction charges.
- Risk-guarded, long-only paper trade journal stored in SQLite; no broker integration and no order placement.
- Daily EMA 9/21 historical backtest.
- HTTP Basic authentication for the web UI and API.
- Docker deployment and Render blueprint.

## Run locally
Requires Python 3.11+.

```bash
python -m venv .venv
# Windows PowerShell: .venv\\Scripts\\Activate.ps1
# macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```
Open http://127.0.0.1:8000. API docs: http://127.0.0.1:8000/docs.

## Cloud deploy (Render)
1. Push this folder to a new GitHub repository.
2. In Render, choose **New > Blueprint**, connect the repository and apply `render.yaml`.
3. Set the `APP_USERNAME` and `APP_PASSWORD` environment variables in Render (use a unique strong password). The app is protected by HTTP Basic authentication.
4. Keep the persistent disk enabled: SQLite paper-trade data is stored at `/var/data/india_trader.db`.
5. After deployment, open the generated `https://...onrender.com` URL and sign in.

Local default credentials are `trader` / `change-me-now`; change them before exposing the app to any network. The app can also be deployed to any Docker-compatible host. Ensure persistent storage is mounted and set `DATABASE_PATH` to that mount.

## NIFTY 500 data
The app fetches `https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv` and caches it at `data/nifty500.csv`. If the host cannot reach this endpoint, download the official constituent CSV and place it at `data/nifty500.csv` (must contain a `Symbol` column). A full 500-symbol scan is slow and subject to data-provider rate limits; start with 20–50 symbols.

## Market data limitations
Yahoo Finance/yfinance is an unofficial, best-effort data source, not an NSE-authorized real-time feed. Intraday data can be delayed, incomplete, unavailable for some symbols, or rate-limited. Historical data availability depends on interval. For reliable live data, integrate a licensed Indian broker/data vendor (e.g. a broker API with explicit market-data entitlement) server-side. Do not put API keys in browser code.

## Risk and costs
The app enforces the lesser of (a) ₹10 gross risk by default and (b) available cash, and rejects a paper trade if quantity is zero or constraints are exceeded. The displayed Indian transaction charges are illustrative estimates, not authoritative broker quotes. Brokerage, STT, exchange charges, SEBI fees, GST, stamp duty and other applicable levies vary by broker, product and current regulation. Verify current rates and the broker contract note. The cost estimate is not a guarantee of maximum realized loss; gaps and slippage can exceed stops.

## Safety
Paper trading only. No broker credentials, order routing, leverage, short selling, derivatives or live execution are included. This is educational research software, not investment advice. A ₹500 capital base may be too small for many NSE cash-equity setups once whole-share sizing and costs are considered; the app intentionally blocks infeasible trades.

## License
This adaptation's new code is provided under MIT. The upstream repository is MIT licensed; see its original license for upstream terms.
