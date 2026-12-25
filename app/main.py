from __future__ import annotations
import os, sqlite3, math, threading
from datetime import datetime, timezone
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Optional
import numpy as np
import pandas as pd
import requests
import yfinance as yf
from fastapi import FastAPI, HTTPException, Depends
from fastapi.security import HTTPBasic, HTTPBasicCredentials
import secrets
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent.parent
DB = os.getenv('DATABASE_PATH', str(ROOT / 'india_trader.db'))
UNIVERSE_URL = 'https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv'

# NSE-listed index ETFs mapped to a Yahoo Finance benchmark ticker for their tracked index.
# Used as a free proxy for ETF premium/discount, since NSE/AMFI do not expose a public
# intraday iNAV feed. This is NOT the true NAV: it is each ETF's close-price deviation
# from its own benchmark index, which captures the same mean-reverting mispricing signal
# researched in the ETF-arbitrage literature (Ben-David/Franzoni/Moussawi; Petajisto 2017)
# but also includes dividend/tracking-error drift, so treat it as a research proxy only.
ETF_INDEX_MAP = {
    'NIFTYBEES': '^NSEI',
    'JUNIORBEES': '^NSMIDCP',
    'BANKBEES': '^NSEBANK',
    'ITBEES': '^CNXIT',
    'NIF100BEES': '^CNX100',
    'MID150BEES': 'NIFTY_MIDCAP_150.NS',
}
security = HTTPBasic()

def require_auth(credentials: HTTPBasicCredentials = Depends(security)):
    expected_user = os.getenv('APP_USERNAME', 'trader')
    expected_password = os.getenv('APP_PASSWORD', 'change-me-now')
    ok_user = secrets.compare_digest(credentials.username.encode(), expected_user.encode())
    ok_pass = secrets.compare_digest(credentials.password.encode(), expected_password.encode())
    if not (ok_user and ok_pass):
        from fastapi import status
        from fastapi.responses import JSONResponse
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail='Invalid application credentials', headers={'WWW-Authenticate': 'Basic'})
    return credentials.username

app = FastAPI(title='India Trader AI', version='0.1.0', description='NSE research and paper-trading workspace', dependencies=[Depends(require_auth)])
app.mount('/static', StaticFiles(directory=str(ROOT / 'app' / 'static')), name='static')

# Illustrative broker cost model. Update rates to match the selected broker and current regulations.
COSTS = {'brokerage_per_order': 20.0, 'stt_sell_intraday': 0.00025, 'exchange_txn': 0.0000297,
         ' sebi_turnover': 0.000001, 'gst': 0.18, 'stamp_buy': 0.00003}


def db():
    c = sqlite3.connect(DB)
    c.row_factory = sqlite3.Row
    c.execute('''CREATE TABLE IF NOT EXISTS paper_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, side TEXT NOT NULL,
        quantity INTEGER NOT NULL, entry REAL NOT NULL, stop REAL, target REAL,
        status TEXT NOT NULL DEFAULT 'OPEN', opened_at TEXT NOT NULL, closed_at TEXT,
        exit REAL, pnl REAL DEFAULT 0, notes TEXT DEFAULT ''
    )''')
    c.commit(); return c


def now_iso(): return datetime.now(timezone.utc).isoformat()


def get_universe():
    path = ROOT / 'data' / 'nifty500.csv'
    if path.exists():
        try:
            df = pd.read_csv(path)
            col = next((x for x in ['Symbol','symbol','SYMBOL'] if x in df.columns), None)
            if col: return sorted(set(df[col].dropna().astype(str).str.strip().tolist())), 'local CSV'
        except Exception: pass
    try:
        r = requests.get(UNIVERSE_URL, timeout=12, headers={'User-Agent':'Mozilla/5.0'})
        r.raise_for_status()
        df = pd.read_csv(pd.io.common.BytesIO(r.content))
        col = next((x for x in ['Symbol','symbol','SYMBOL'] if x in df.columns), None)
        if not col: raise ValueError('CSV has no Symbol column')
        syms = sorted(set(df[col].dropna().astype(str).str.strip().tolist()))
        if len(syms) < 400: raise ValueError('Unexpectedly small NIFTY 500 list')
        df.to_csv(path, index=False)
        return syms, 'Nifty Indices constituent CSV'
    except Exception as e:
        return [], f'Universe unavailable: {e}'


def fetch_history(symbol: str, period='1mo', interval='1d') -> pd.DataFrame:
    ticker = symbol.upper().replace('.NS','') + '.NS'
    df = yf.Ticker(ticker).history(period=period, interval=interval, auto_adjust=False)
    if df is None or df.empty: return pd.DataFrame()
    df = df.rename(columns={c:c.lower().replace(' ','_') for c in df.columns})
    return df.dropna(subset=['close'])


def indicators(df: pd.DataFrame):
    c = df['close'].astype(float); h = df['high'].astype(float); l = df['low'].astype(float)
    v = df['volume'].astype(float) if 'volume' in df else pd.Series(0, index=df.index)
    ema9 = c.ewm(span=9, adjust=False).mean(); ema21 = c.ewm(span=21, adjust=False).mean()
    delta = c.diff(); gain = delta.clip(lower=0).rolling(14).mean(); loss = -delta.clip(upper=0).rolling(14).mean()
    rs = gain / loss.replace(0, np.nan); rsi = 100 - 100/(1+rs)
    tr = pd.concat([h-l, (h-c.shift()).abs(), (l-c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(14).mean()
    vol_avg = v.rolling(20).mean()
    return ema9, ema21, rsi, atr, vol_avg


def scan_one(symbol, style='swing'):
    period, interval = ('5d','5m') if style == 'intraday' else ('6mo','1d')
    try:
        d = fetch_history(symbol, period, interval)
        if len(d) < 30: return None
        e9,e21,rsi,atr,va = indicators(d)
        last = d.iloc[-1]; prev = d.iloc[-2]
        price=float(last.close); r=float(rsi.iloc[-1]) if pd.notna(rsi.iloc[-1]) else 50
        a=float(atr.iloc[-1]) if pd.notna(atr.iloc[-1]) else price*.015
        vr=float(last.volume/va.iloc[-1]) if pd.notna(va.iloc[-1]) and va.iloc[-1] else 0
        recent_high=float(d.high.iloc[-21:-1].max()) if len(d)>21 else float(d.high.max())
        trend = float(e9.iloc[-1]) > float(e21.iloc[-1])
        breakout = price > recent_high
        score = 0
        score += 30 if trend else 0
        score += 25 if breakout else 0
        score += 20 if 52 <= r <= 70 else (8 if 45 <= r < 52 else 0)
        score += 15 if vr >= 1.5 else (7 if vr >= 1.1 else 0)
        score += 10 if price > float(e9.iloc[-1]) else 0
        setup = 'Breakout' if breakout else ('Trend continuation' if trend and 52 <= r <= 70 else ('Oversold bounce watch' if r < 35 else 'Watchlist'))
        side = 'BUY' if score >= 55 and trend else 'WATCH'
        stamp = d.index[-1]
        if hasattr(stamp,'isoformat'): stamp=stamp.isoformat()
        return {'symbol':symbol,'price':round(price,2),'change_pct':round((price/float(prev.close)-1)*100,2),
                'rsi':round(r,1),'atr':round(a,2),'volume_ratio':round(vr,2),'score':score,'setup':setup,
                'signal':side,'ema9':round(float(e9.iloc[-1]),2),'ema21':round(float(e21.iloc[-1]),2),
                'bar_time':str(stamp),'interval':interval}
    except Exception as e:
        return {'symbol':symbol,'error':str(e)[:160]}


def etf_tracking_deviation(etf_symbol: str, index_ticker: str, period='3mo', window=10):
    try:
        etf_df = fetch_history(etf_symbol, period, '1d')
        idx_df = yf.Ticker(index_ticker).history(period=period, interval='1d', auto_adjust=False)
    except Exception:
        return None
    if etf_df.empty or idx_df is None or idx_df.empty:
        return None
    idx_df = idx_df.rename(columns={c: c.lower().replace(' ', '_') for c in idx_df.columns})
    merged = etf_df[['close']].join(idx_df[['close']], how='inner', lsuffix='_etf', rsuffix='_idx')
    if len(merged) < window + 2:
        return None
    ratio = merged['close_etf'] / merged['close_idx']
    roll_mean = ratio.rolling(window).mean()
    roll_std = ratio.rolling(window).std()
    z = (ratio - roll_mean) / roll_std.replace(0, np.nan)
    last_z = float(z.iloc[-1]) if pd.notna(z.iloc[-1]) else None
    if last_z is None:
        return None
    persisted_days = 0
    for v in reversed(z.tolist()):
        if pd.isna(v) or (v > 0) != (last_z > 0):
            break
        persisted_days += 1
    return {
        'symbol': etf_symbol, 'benchmark': index_ticker,
        'last_etf_close': round(float(merged['close_etf'].iloc[-1]), 2),
        'tracking_zscore': round(last_z, 2),
        'deviation_pct': round(float((ratio.iloc[-1] / roll_mean.iloc[-1] - 1) * 100), 3) if pd.notna(roll_mean.iloc[-1]) else None,
        'persisted_days': persisted_days,
        'signal': 'LONG (cheap vs benchmark)' if last_z <= -1 else ('SHORT/AVOID (rich vs benchmark)' if last_z >= 1 else 'NEUTRAL'),
    }


class PlanRequest(BaseModel):
    symbol: str
    entry: float = Field(gt=0)
    stop: float = Field(gt=0)
    target: Optional[float] = Field(default=None, gt=0)
    capital: float = Field(default=500, gt=0)
    risk_pct: float = Field(default=2, gt=0, le=2)

class TradeRequest(PlanRequest):
    quantity: Optional[int] = Field(default=None, ge=1)
    notes: str = ''

class CloseRequest(BaseModel):
    exit: float = Field(gt=0)

@app.get('/')
def home(): return FileResponse(ROOT/'app'/'static'/'index.html')

@app.get('/api/health')
def health():
    return {'status':'ok','app':'India Trader AI','mode':'paper_only','time':now_iso(),'market_timezone':'Asia/Kolkata'}

@app.get('/api/universe')
def universe():
    syms, source = get_universe()
    return {'count':len(syms),'symbols':syms,'source':source,'as_of':now_iso()}

@app.get('/api/quote/{symbol}')
def quote(symbol: str, period: str='5d', interval: str='5m'):
    if period not in ['1d','5d','1mo','3mo','6mo','1y','2y']: raise HTTPException(400,'Unsupported period')
    if interval not in ['1m','2m','5m','15m','30m','60m','1d','1wk']: raise HTTPException(400,'Unsupported interval')
    d=fetch_history(symbol,period,interval)
    if d.empty: raise HTTPException(404,'No market data returned for this symbol')
    rows=[]
    for idx,row in d.tail(300).iterrows():
        rows.append({'time':int(pd.Timestamp(idx).timestamp()),'open':round(float(row.open),2),'high':round(float(row.high),2),'low':round(float(row.low),2),'close':round(float(row.close),2),'volume':int(row.volume) if pd.notna(row.volume) else 0})
    return {'symbol':symbol.upper(),'ticker':symbol.upper()+'.NS','source':'Yahoo Finance chart feed (unofficial)','mode':'best-effort intraday / historical','as_of':now_iso(),'last_bar':rows[-1]['time'],'bars':rows}

@app.get('/api/scan')
def scan(style: str='swing', limit: int=30, symbols: str=''):
    if style not in ['intraday','swing']: raise HTTPException(400,'style must be intraday or swing')
    if symbols.strip(): syms=[x.strip().upper().replace('.NS','') for x in symbols.split(',') if x.strip()]
    else:
        all_syms, src=get_universe()
        if not all_syms: raise HTTPException(503,src+'; upload data/nifty500.csv with a Symbol column or retry later')
        syms=all_syms[:max(1,min(limit,500))]
    syms=syms[:500]
    results=[]
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures=[pool.submit(scan_one,s,style) for s in syms]
        for f in as_completed(futures):
            x=f.result()
            if x and not x.get('error'): results.append(x)
    results.sort(key=lambda x:(x['score'],x['volume_ratio']),reverse=True)
    return {'style':style,'requested':len(syms),'returned':len(results),'results':results,'source':'Yahoo Finance chart feed (unofficial)','as_of':now_iso(),'universe':'NIFTY 500 when no custom symbols supplied','note':'Intraday quotes may be delayed, incomplete or rate-limited. Confirm with an authorized broker feed.'}

@app.post('/api/plan')
def plan(req: PlanRequest):
    if req.stop >= req.entry: raise HTTPException(400,'For a long-only BUY plan, stop must be below entry')
    risk_cash=req.capital*req.risk_pct/100
    per_share=req.entry-req.stop
    qty_risk=math.floor(risk_cash/per_share)
    qty_cash=math.floor(req.capital/req.entry)
    qty=max(0,min(qty_risk,qty_cash))
    gross=qty*req.entry
    risk=qty*per_share
    target=req.target if req.target else req.entry+per_share*2
    rr=(target-req.entry)/per_share
    # Approximate intraday equity delivery-free charges; illustrative only.
    turnover=gross*2
    brokerage=min(COSTS['brokerage_per_order']*2,turnover*0.0003)
    exch=turnover*COSTS['exchange_txn']; sebi=turnover*COSTS[' sebi_turnover']; stt=gross*COSTS['stt_sell_intraday']; stamp=gross*COSTS['stamp_buy']
    gst=(brokerage+exch)*COSTS['gst']; charges=brokerage+exch+sebi+stt+stamp+gst
    return {'symbol':req.symbol.upper(),'capital':req.capital,'risk_pct':req.risk_pct,'max_risk_inr':round(risk_cash,2),
            'quantity':qty,'position_value':round(gross,2),'risk_at_stop':round(risk,2),'unused_cash':round(req.capital-gross,2),
            'entry':req.entry,'stop':req.stop,'target':round(target,2),'reward_risk':round(rr,2),
            'estimated_round_trip_costs_inr':round(charges,2),'estimated_net_risk_inr':round(risk+charges,2),
            'feasible':qty>0 and risk+charges<=risk_cash,'cost_model':'Illustrative estimate; broker and current statutory rates vary'}

@app.get('/api/trades')
def trades():
    c=db(); rows=[dict(x) for x in c.execute('SELECT * FROM paper_trades ORDER BY id DESC').fetchall()]; c.close()
    return {'trades':rows,'as_of':now_iso()}

@app.post('/api/trades')
def open_trade(req: TradeRequest):
    if req.stop>=req.entry: raise HTTPException(400,'Stop must be below entry for long-only paper trades')
    p=plan(PlanRequest(symbol=req.symbol,entry=req.entry,stop=req.stop,target=req.target,capital=req.capital,risk_pct=req.risk_pct))
    q=req.quantity if req.quantity is not None else p['quantity']
    if q<1: raise HTTPException(400,'Position size is zero. With ₹500 capital and 2% risk, this setup may be too expensive or have a stop that is too wide.')
    if q*req.entry>req.capital: raise HTTPException(400,'Quantity exceeds available paper capital')
    if q*(req.entry-req.stop)>req.capital*req.risk_pct/100+0.01: raise HTTPException(400,'Quantity breaches maximum risk limit')
    c=db(); cur=c.execute('INSERT INTO paper_trades(symbol,side,quantity,entry,stop,target,status,opened_at,notes) VALUES(?,?,?,?,?,?,?,?,?)',
        (req.symbol.upper(), 'BUY', q, req.entry, req.stop, req.target or p['target'],'OPEN',now_iso(),req.notes))
    c.commit(); tid=cur.lastrowid; c.close()
    return {'id':tid,'status':'OPEN','quantity':q,'message':'Paper trade recorded. No broker order was sent.'}

@app.post('/api/trades/{trade_id}/close')
def close_trade(trade_id:int, req:CloseRequest):
    c=db(); row=c.execute('SELECT * FROM paper_trades WHERE id=? AND status="OPEN"',(trade_id,)).fetchone()
    if not row: c.close(); raise HTTPException(404,'Open paper trade not found')
    pnl=(req.exit-row['entry'])*row['quantity']
    c.execute('UPDATE paper_trades SET status="CLOSED",exit=?,closed_at=?,pnl=? WHERE id=?',(req.exit,now_iso(),round(pnl,2),trade_id)); c.commit(); c.close()
    return {'id':trade_id,'status':'CLOSED','gross_pnl':round(pnl,2),'message':'Paper trade closed; estimated charges not deducted from displayed gross P&L.'}

@app.get('/api/backtest/{symbol}')
def backtest(symbol:str, period:str='1y'):
    if period not in ['3mo','6mo','1y','2y','5y']: raise HTTPException(400,'period must be 3mo, 6mo, 1y, 2y or 5y')
    d=fetch_history(symbol,period,'1d')
    if len(d)<40: raise HTTPException(404,'Not enough historical data for backtest')
    e9=d.close.ewm(span=9,adjust=False).mean(); e21=d.close.ewm(span=21,adjust=False).mean()
    sig=(e9>e21).astype(int); changes=sig.diff().fillna(0)
    daily=d.close.pct_change().fillna(0)*sig.shift(1).fillna(0)
    trades=int((changes==1).sum()); wins=int(((daily>0)&(sig.shift(1)>0)).sum())
    equity=(1+daily).cumprod(); dd=(equity/equity.cummax()-1).min()
    return {'symbol':symbol.upper(),'strategy':'EMA 9/21 long-only crossover','period':period,'bars':len(d),'signals':trades,
            'strategy_return_pct':round((equity.iloc[-1]-1)*100,2),'buy_hold_return_pct':round((d.close.iloc[-1]/d.close.iloc[0]-1)*100,2),
            'max_drawdown_pct':round(float(dd)*100,2),'profitable_days':wins,'as_of':now_iso(),
            'caveat':'Research-only close-to-close simulation; excludes slippage, costs, taxes, corporate actions and execution constraints. Not predictive.'}

@app.get('/api/etf/premium-discount')
def etf_premium_discount(window: int = 10):
    """Research-only proxy for ETF premium/discount mean-reversion.

    Ranks NSE index-ETFs by how far each one's close price has drifted from its
    own benchmark index (z-score of ETF/index ratio vs its own rolling mean),
    standing in for a true ETF-price-vs-NAV premium since NSE/AMFI publish no
    free intraday iNAV feed. Based on academic findings that ETF premiums/
    discounts tend to mean-revert (Petajisto 2017; bond-ETF premium decile
    studies): long the most "cheap" ETFs vs benchmark, avoid/short the richest.
    """
    results = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = {pool.submit(etf_tracking_deviation, sym, idx, '3mo', window): sym for sym, idx in ETF_INDEX_MAP.items()}
        for f in as_completed(futures):
            r = f.result()
            if r: results.append(r)
    results.sort(key=lambda x: x['tracking_zscore'])
    return {
        'as_of': now_iso(), 'window_days': window,
        'universe': list(ETF_INDEX_MAP.keys()),
        'returned': len(results), 'ranked_cheap_to_rich': results,
        'strategy': 'Long lowest z-score decile (ETF price below its own recent average relative to benchmark), avoid/short highest decile; rebalance periodically.',
        'caveat': 'Proxy signal only: ETF price vs its own benchmark index, not true NAV. Mean-reversion in a 60-day NIFTYBEES/BANKBEES/ITBEES backtest showed positive but inconsistent abnormal returns versus buy-and-hold; not predictive, not investment advice, excludes costs and slippage.',
    }


@app.get('/api/config')
def config(): return {'market':'NSE','universe':'NIFTY 500','capital_inr':500,'risk_pct':2,'risk_inr':10,'mode':'paper_only','timezone':'Asia/Kolkata','data_provider':'Yahoo Finance chart feed (unofficial)','cost_assumptions':COSTS}
