#!/usr/bin/env python3
"""
OptViz Local Server & Alpaca Market Data Proxy
Serves static UI files and proxies real-time stock/options data from:
  - Alpaca Market Data API v2 Stocks (SIP / IEX)
  - Alpaca Market Data API v1beta1 Options Snapshots (OPRA / Indicative)

Uses only the Python 3 standard library (no pip installs required).
Credentials can come from:
  - Environment variables (APCA_API_KEY_ID, APCA_API_SECRET_KEY)
  - A local .env file in this directory
  - Saved via the Alpaca Settings modal (.optviz.local.json, gitignored)
"""

from __future__ import annotations

import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent
CONFIG_FILE = ROOT_DIR / ".optviz.local.json"
POSITIONS_FILE = ROOT_DIR / ".optviz.positions.json"
ENV_FILE = ROOT_DIR / ".env"

OCC_RE = re.compile(r"^([A-Z0-9.\-]{1,6})(\d{6})([CP])(\d{8})$")


def load_dotenv() -> dict[str, str]:
    vals: dict[str, str] = {}
    if not ENV_FILE.exists():
        return vals
    try:
        for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k:
                vals[k] = v
    except Exception:
        pass
    return vals


def load_config() -> dict[str, Any]:
    dotenv = load_dotenv()

    def env_first(*names: str, default: str = "") -> str:
        for n in names:
            if os.environ.get(n):
                return os.environ[n].strip()
            if dotenv.get(n):
                return dotenv[n].strip()
        return default

    cfg: dict[str, Any] = {
        "alpacaKey": env_first("APCA_API_KEY_ID", "ALPACA_API_KEY"),
        "alpacaSecret": env_first("APCA_API_SECRET_KEY", "ALPACA_SECRET_KEY"),
        "alpacaStockFeed": env_first("ALPACA_STOCK_FEED", default="sip"),
        "alpacaOptionsFeed": env_first("ALPACA_OPTIONS_FEED", default="opra"),
    }

    if CONFIG_FILE.exists():
        try:
            saved = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for k in ("alpacaKey", "alpacaSecret", "alpacaStockFeed", "alpacaOptionsFeed"):
                    if k in saved and saved[k] is not None and str(saved[k]).strip() != "":
                        cfg[k] = str(saved[k]).strip()
        except Exception:
            pass

    return cfg


def save_config(updates: dict[str, Any]) -> dict[str, Any]:
    current = load_config()
    for k in ("alpacaKey", "alpacaSecret", "alpacaStockFeed", "alpacaOptionsFeed"):
        if k in updates:
            val = updates[k]
            if k == "alpacaSecret" and (val is None or val == "" or val == "********"):
                continue
            if val is None:
                continue
            current[k] = str(val).strip()

    if updates.get("clearAlpaca"):
        current["alpacaKey"] = ""
        current["alpacaSecret"] = ""

    CONFIG_FILE.write_text(json.dumps(current, indent=2), encoding="utf-8")
    return current


def load_positions() -> list[dict[str, Any]]:
    if not POSITIONS_FILE.exists():
        return []
    try:
        data = json.loads(POSITIONS_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def save_positions(positions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    POSITIONS_FILE.write_text(json.dumps(positions, indent=2), encoding="utf-8")
    return positions


def mask_key(val: str) -> str:
    if not val:
        return ""
    if len(val) <= 8:
        return val[:2] + "..." + val[-2:]
    return val[:4] + "..." + val[-4:]


def public_config(cfg: dict[str, Any]) -> dict[str, Any]:
    return {
        "alpacaConfigured": bool(cfg["alpacaKey"] and cfg["alpacaSecret"]),
        "alpacaKeyMasked": mask_key(cfg["alpacaKey"]),
        "alpacaStockFeed": cfg["alpacaStockFeed"],
        "alpacaOptionsFeed": cfg["alpacaOptionsFeed"],
    }


def http_get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 8.0) -> Any:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw.strip():
                return None
            return json.loads(raw)
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            pass
        raise RuntimeError(f"HTTP {e.code} from {urllib.parse.urlparse(url).netloc}: {body or e.reason}")
    except urllib.error.URLError as e:
        raise RuntimeError(f"Connection failed ({urllib.parse.urlparse(url).netloc}): {e.reason}")


def calc_dte(exp_str: str) -> float:
    """Return remaining calendar days until 4:00 PM ET (21:00 UTC) on expiration date.
    Preserves fractional intraday time for 0DTE contracts before market close."""
    try:
        clean = exp_str.replace("-", "")
        exp_dt = datetime.datetime(
            int(clean[:4]), int(clean[4:6]), int(clean[6:8]), 21, 0, 0, tzinfo=datetime.timezone.utc
        )
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        diff_days = (exp_dt - now_utc).total_seconds() / 86400.0
        if diff_days <= 0:
            return 0.0
        if diff_days < 1.0:
            return round(max(0.02, diff_days), 3)
        return round(diff_days, 2)
    except Exception:
        return 0.0


def normalize_date(exp_str: str) -> str:
    clean = str(exp_str).strip().replace("-", "")
    if len(clean) == 8 and clean.isdigit():
        return f"{clean[:4]}-{clean[4:6]}-{clean[6:8]}"
    return str(exp_str).strip()


def parse_occ_symbol(sym: str) -> dict[str, Any] | None:
    m = OCC_RE.match(sym.strip().upper())
    if not m:
        return None
    root, yymmdd, cp, strike_raw = m.groups()
    exp = f"20{yymmdd[:2]}-{yymmdd[2:4]}-{yymmdd[4:6]}"
    return {
        "root": root,
        "expiration": exp,
        "right": "call" if cp == "C" else "put",
        "strike": int(strike_raw) / 1000.0,
    }


# ---------------------------------------------------------------------------
# ALPACA MARKET DATA CLIENT (SIP / IEX Stocks + OPRA / Indicative Options)
# ---------------------------------------------------------------------------

def alpaca_headers(cfg: dict[str, Any]) -> dict[str, str]:
    if not cfg["alpacaKey"] or not cfg["alpacaSecret"]:
        raise RuntimeError("Alpaca API key & secret are not configured. Open Alpaca Feed settings to add them.")
    return {
        "APCA-API-KEY-ID": cfg["alpacaKey"],
        "APCA-API-SECRET-KEY": cfg["alpacaSecret"],
        "Accept": "application/json",
        "User-Agent": "OptViz/1.0",
    }


def alpaca_get_quote(symbol: str, cfg: dict[str, Any]) -> dict[str, Any]:
    sym = symbol.upper().strip()
    headers = alpaca_headers(cfg)
    feeds = [cfg["alpacaStockFeed"]]
    if "iex" not in feeds:
        feeds.append("iex")

    last_err = None
    data = None
    used_feed = feeds[0]
    for feed in feeds:
        url = f"https://data.alpaca.markets/v2/stocks/{urllib.parse.quote(sym)}/snapshot?feed={urllib.parse.quote(feed)}"
        try:
            data = http_get_json(url, headers=headers)
            used_feed = feed
            break
        except Exception as e:
            last_err = e
            if "403" in str(e) or "422" in str(e) or "subscription" in str(e).lower():
                continue
            raise

    if not isinstance(data, dict):
        raise RuntimeError(str(last_err or f"No stock snapshot returned for {sym}"))

    latest_trade = data.get("latestTrade") or {}
    latest_quote = data.get("latestQuote") or {}
    daily_bar = data.get("dailyBar") or {}
    prev_bar = data.get("prevDailyBar") or {}

    bid = float(latest_quote.get("bp") or 0)
    ask = float(latest_quote.get("ap") or 0)
    trade_p = float(latest_trade.get("p") or 0)
    close_p = float(daily_bar.get("c") or 0)
    prev_close = float(prev_bar.get("c") or 0)

    spot = trade_p or ((bid + ask) / 2.0 if bid > 0 and ask > 0 else 0) or close_p or prev_close
    if spot <= 0:
        raise RuntimeError(f"Alpaca returned no usable price for {sym}.")

    change = (spot - prev_close) if prev_close > 0 else 0.0
    change_pct = (change / prev_close * 100.0) if prev_close > 0 else 0.0

    return {
        "provider": "alpaca",
        "feed": used_feed,
        "symbol": sym,
        "spot": round(spot, 4),
        "bid": round(bid, 4) if bid else None,
        "ask": round(ask, 4) if ask else None,
        "prevClose": round(prev_close, 4) if prev_close else None,
        "change": round(change, 4),
        "changePct": round(change_pct, 2),
        "timestamp": latest_trade.get("t") or latest_quote.get("t") or datetime.datetime.utcnow().isoformat() + "Z",
    }


def alpaca_parse_snapshot_map(snapshots: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for occ, snap in (snapshots or {}).items():
        parsed = parse_occ_symbol(occ)
        if not parsed:
            continue
        q = snap.get("latestQuote") or {}
        tr = snap.get("latestTrade") or {}
        gr = snap.get("greeks") or {}

        bid = float(q.get("bp") or 0)
        ask = float(q.get("ap") or 0)
        last = float(tr.get("p") or 0)
        mid = (bid + ask) / 2.0 if (bid > 0 and ask > 0) else (last or ask or bid)

        iv_raw = snap.get("impliedVolatility")
        iv_pct = round(float(iv_raw) * 100.0, 2) if iv_raw is not None else None

        out.append({
            "symbol": occ,
            "expiration": parsed["expiration"],
            "dte": calc_dte(parsed["expiration"]),
            "strike": parsed["strike"],
            "right": parsed["right"],
            "bid": round(bid, 4) if bid > 0 else 0.0,
            "ask": round(ask, 4) if ask > 0 else 0.0,
            "mid": round(mid, 4) if mid > 0 else 0.0,
            "last": round(last, 4) if last > 0 else 0.0,
            "iv": iv_pct,
            "delta": round(float(gr["delta"]), 4) if gr.get("delta") is not None else None,
            "gamma": round(float(gr["gamma"]), 5) if gr.get("gamma") is not None else None,
            "theta": round(float(gr["theta"]), 4) if gr.get("theta") is not None else None,
            "vega": round(float(gr["vega"]), 4) if gr.get("vega") is not None else None,
            "rho": round(float(gr["rho"]), 4) if gr.get("rho") is not None else None,
        })
    return out


def alpaca_fetch_options_pages(
    symbol: str, cfg: dict[str, Any], params: dict[str, Any], max_pages: int = 3
) -> tuple[list[dict[str, Any]], str]:
    sym = symbol.upper().strip()
    headers = alpaca_headers(cfg)
    feeds = [cfg["alpacaOptionsFeed"]]
    if "indicative" not in feeds:
        feeds.append("indicative")

    last_err = None
    for feed in feeds:
        contracts: list[dict[str, Any]] = []
        page_token = None
        try:
            for _ in range(max_pages):
                qparams = {k: str(v) for k, v in params.items() if v is not None}
                qparams["feed"] = feed
                qparams["limit"] = str(params.get("limit", 1000))
                if page_token:
                    qparams["page_token"] = page_token
                qs = urllib.parse.urlencode(qparams)
                url = f"https://data.alpaca.markets/v1beta1/options/snapshots/{urllib.parse.quote(sym)}?{qs}"
                data = http_get_json(url, headers=headers, timeout=10.0)
                if not isinstance(data, dict):
                    break
                contracts.extend(alpaca_parse_snapshot_map(data.get("snapshots") or {}))
                page_token = data.get("next_page_token")
                if not page_token:
                    break
            return contracts, feed
        except Exception as e:
            last_err = e
            if "403" in str(e) or "422" in str(e) or "subscription" in str(e).lower():
                continue
            raise

    raise RuntimeError(str(last_err or f"Failed to fetch Alpaca option chain for {sym}"))


def alpaca_get_chain(symbol: str, cfg: dict[str, Any], expiration: str | None = None) -> dict[str, Any]:
    quote = alpaca_get_quote(symbol, cfg)
    spot = quote["spot"]
    today = datetime.date.today().isoformat()

    # Step 1: Discover available expirations near the money in 1 fast call
    narrow_contracts, opt_feed = alpaca_fetch_options_pages(
        symbol,
        cfg,
        {
            "expiration_date_gte": today,
            "strike_price_gte": round(spot * 0.94, 2),
            "strike_price_lte": round(spot * 1.06, 2),
            "limit": 1000,
        },
        max_pages=2,
    )
    expirations = sorted({c["expiration"] for c in narrow_contracts})

    if not expirations:
        broad_contracts, opt_feed = alpaca_fetch_options_pages(
            symbol,
            cfg,
            {"expiration_date_gte": today, "limit": 1000},
            max_pages=1,
        )
        expirations = sorted({c["expiration"] for c in broad_contracts})

    selected_exp = normalize_date(expiration) if expiration else None
    if selected_exp and expirations and selected_exp not in expirations:
        # Snap to nearest listed OPRA expiration when a non-expiration date (e.g. default date picker) is requested
        target_dte = calc_dte(selected_exp)
        selected_exp = min(expirations, key=lambda e: abs(calc_dte(e) - target_dte))
    elif not selected_exp and expirations:
        preferred = [e for e in expirations if calc_dte(e) >= 7]
        selected_exp = preferred[0] if preferred else expirations[0]

    contracts = []
    if selected_exp:
        contracts, opt_feed = alpaca_fetch_options_pages(
            symbol,
            cfg,
            {
                "expiration_date": selected_exp,
                "strike_price_gte": round(spot * 0.65, 2),
                "strike_price_lte": round(spot * 1.35, 2),
                "limit": 1000,
            },
            max_pages=2,
        )

    contracts.sort(key=lambda c: (c["strike"], 0 if c["right"] == "call" else 1))

    return {
        **quote,
        "optionsFeed": opt_feed,
        "expirations": expirations[:24],
        "selectedExpiration": selected_exp,
        "contracts": contracts,
    }


def alpaca_get_history(
    symbol: str,
    cfg: dict[str, Any],
    timeframe_key: str = "1M_LIVE",
    expiration: str | None = None,
    strike_count: int = 19,
    session_date: str | None = None,
) -> dict[str, Any]:
    """Fetch aligned historical stock bars (SIP/IEX) + bulk OPRA option bars for N strikes around ATM.
    When session_date (YYYY-MM-DD) is provided for intraday timeframes, fetches that exact trading day's
    regular market session (9:30 AM - 4:00 PM ET) and centers strikes on that day's stock price."""
    sym = symbol.upper().strip()
    headers = alpaca_headers(cfg)
    chain = alpaca_get_chain(sym, cfg, expiration)
    spot = chain["spot"]

    tf_map = {
        "1M_30": ("1Min", 4, 1, 390),
        "1M_LIVE": ("1Min", 4, 1, 390),
        "1D": ("5Min", 6, 1, 120),
        "15M": ("15Min", 7, 2, 120),
        "5D": ("30Min", 12, 5, 160),
        "1M": ("1Hour", 36, 22, 180),
        "3M": ("1Day", 100, 66, 120),
    }
    tf_norm = timeframe_key.upper()
    bar_tf, lookback_days, keep_sessions, max_bars = tf_map.get(tf_norm, ("1Min", 4, 1, 390))

    today_str = datetime.date.today().isoformat()
    norm_date = normalize_date(session_date) if session_date else None
    is_historical_day = bool(
        norm_date
        and len(norm_date) == 10
        and norm_date < today_str
        and tf_norm in ("1M_30", "1M_LIVE", "1D", "15M")
    )

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    if is_historical_day and norm_date:
        # Query full day UTC window covering both EDT (13:30-20:00Z) and EST (14:30-21:00Z)
        start_iso = f"{norm_date}T13:00:00Z"
        end_iso = f"{norm_date}T21:15:00Z"
    else:
        start_dt = now_utc - datetime.timedelta(days=lookback_days)
        start_iso = start_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        end_iso = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")

    # 1. Fetch underlying stock historical bars (SIP with IEX fallback)
    feeds = [cfg["alpacaStockFeed"]]
    if "iex" not in feeds:
        feeds.append("iex")

    stock_bars: list[dict[str, Any]] = []
    used_feed = feeds[0]
    last_err = None
    for feed in feeds:
        qs = urllib.parse.urlencode({
            "timeframe": bar_tf,
            "start": start_iso,
            "end": end_iso,
            "feed": feed,
            "adjustment": "raw",
            "limit": "1000",
            "sort": "asc" if is_historical_day else "desc",
        })
        url = f"https://data.alpaca.markets/v2/stocks/{urllib.parse.quote(sym)}/bars?{qs}"
        try:
            data = http_get_json(url, headers=headers, timeout=10.0)
            bars = (data or {}).get("bars") or []
            if bars:
                stock_bars = bars if is_historical_day else list(reversed(bars))
                used_feed = feed
                break
        except Exception as e:
            last_err = e
            if "403" in str(e) or "422" in str(e) or "subscription" in str(e).lower():
                continue
            raise

    if not stock_bars:
        if is_historical_day and norm_date:
            raise RuntimeError(f"No trading bars found for {sym} on {norm_date} (weekend or market holiday).")
        raise RuntimeError(str(last_err or f"No historical stock bars returned for {sym} ({timeframe_key})"))

    # Filter to regular market session / last N distinct trading dates
    if is_historical_day:
        # Filter strictly to regular market hours (9:30 AM - 4:00 PM ET)
        # Dec-Feb is EST (14:30-21:00Z); Mar-Nov is EDT (13:30-20:00Z)
        month = int(norm_date[5:7]) if norm_date else 1
        rth_start, rth_end = ("13:30", "20:05") if 4 <= month <= 10 else ("14:30", "21:05")
        rth = [b for b in stock_bars if rth_start <= str(b.get("t", ""))[11:16] <= rth_end]
        if len(rth) >= 2:
            stock_bars = rth
    elif tf_norm in ("1M_30", "1M_LIVE", "1D", "15M", "5D"):
        dates = sorted({str(b.get("t", ""))[:10] for b in stock_bars if b.get("t")})
        keep_dates = set(dates[-keep_sessions:])
        stock_bars = [b for b in stock_bars if str(b.get("t", ""))[:10] in keep_dates]

        if tf_norm in ("1M_30", "1M_LIVE", "1D", "15M") and stock_bars:
            month = int(str(stock_bars[-1].get("t", "2026-01-01"))[5:7])
            rth_start, rth_end = ("13:30", "20:05") if 4 <= month <= 10 else ("14:30", "21:05")
            rth = [b for b in stock_bars if rth_start <= str(b.get("t", ""))[11:16] <= rth_end]
            if len(rth) >= 2:
                stock_bars = rth

    if len(stock_bars) > max_bars:
        stock_bars = stock_bars[-max_bars:]

    # Reference price to center strikes around: use that historical day's close when viewing a past day!
    ref_spot = float(stock_bars[-1]["c"]) if is_historical_day else spot
    actual_session_date = str(stock_bars[-1].get("t", ""))[:10]

    # 2. Pick N strikes closest to ref_spot from the chain
    by_strike: dict[float, dict[str, Any]] = {}
    for c in chain.get("contracts") or []:
        k = float(c["strike"])
        if k not in by_strike:
            by_strike[k] = {"strike": k, "call": None, "put": None}
        if c["right"] == "call":
            by_strike[k]["call"] = c
        else:
            by_strike[k]["put"] = c

    all_strikes = sorted(by_strike.keys())
    strike_count = max(5, min(25, int(strike_count)))
    if len(all_strikes) > strike_count:
        all_strikes.sort(key=lambda k: abs(k - ref_spot))
        chosen_strikes = sorted(all_strikes[:strike_count])
    else:
        chosen_strikes = all_strikes

    occ_symbols: list[str] = []
    for k in chosen_strikes:
        if by_strike[k]["call"]:
            occ_symbols.append(by_strike[k]["call"]["symbol"])
        if by_strike[k]["put"]:
            occ_symbols.append(by_strike[k]["put"]["symbol"])

    # 3. Bulk-fetch historical option bars for all chosen Call + Put contracts in 1 call
    option_bars_map: dict[str, list[dict[str, Any]]] = {}
    if occ_symbols and stock_bars:
        bar_start = stock_bars[0]["t"]
        bar_end = stock_bars[-1]["t"]
        try:
            page_token = None
            for _ in range(3):
                qparams: dict[str, str] = {
                    "symbols": ",".join(occ_symbols),
                    "timeframe": bar_tf,
                    "start": bar_start,
                    "end": bar_end,
                    "limit": "10000",
                    "sort": "asc",
                }
                if page_token:
                    qparams["page_token"] = page_token
                url = "https://data.alpaca.markets/v1beta1/options/bars?" + urllib.parse.urlencode(qparams)
                odata = http_get_json(url, headers=headers, timeout=12.0)
                if not isinstance(odata, dict):
                    break
                for osym, obars in (odata.get("bars") or {}).items():
                    option_bars_map.setdefault(osym, []).extend(obars or [])
                page_token = odata.get("next_page_token")
                if not page_token:
                    break
        except Exception:
            # Graceful fallback: frontend can still render BS marks along real stock bars
            pass

    strikes_payload = []
    for k in chosen_strikes:
        entry = by_strike[k]
        call_c = entry["call"]
        put_c = entry["put"]
        strikes_payload.append({
            "strike": k,
            "call": {
                **call_c,
                "bars": [
                    {
                        "t": b["t"],
                        "o": b.get("o", b["c"]),
                        "h": b.get("h", b["c"]),
                        "l": b.get("l", b["c"]),
                        "c": b["c"],
                        "v": b.get("v", 0),
                    }
                    for b in option_bars_map.get(call_c["symbol"], [])
                ],
            } if call_c else None,
            "put": {
                **put_c,
                "bars": [
                    {
                        "t": b["t"],
                        "o": b.get("o", b["c"]),
                        "h": b.get("h", b["c"]),
                        "l": b.get("l", b["c"]),
                        "c": b["c"],
                        "v": b.get("v", 0),
                    }
                    for b in option_bars_map.get(put_c["symbol"], [])
                ],
            } if put_c else None,
        })

    return {
        "provider": "alpaca",
        "feed": used_feed,
        "optionsFeed": chain.get("optionsFeed", cfg["alpacaOptionsFeed"]),
        "symbol": sym,
        "spot": ref_spot if is_historical_day else spot,
        "liveSpot": spot,
        "isHistoricalDay": is_historical_day,
        "sessionDate": actual_session_date,
        "prevClose": chain.get("prevClose"),
        "change": chain.get("change", 0),
        "changePct": chain.get("changePct", 0),
        "timeframe": timeframe_key.upper(),
        "barTimeframe": bar_tf,
        "expirations": chain.get("expirations", []),
        "selectedExpiration": chain.get("selectedExpiration"),
        "stockBars": [
            {
                "t": b["t"],
                "o": b.get("o", b["c"]),
                "h": b.get("h", b["c"]),
                "l": b.get("l", b["c"]),
                "c": b["c"],
                "v": b.get("v", 0),
            }
            for b in stock_bars
        ],
        "strikes": strikes_payload,
    }


def test_alpaca(cfg: dict[str, Any]) -> dict[str, Any]:
    if not cfg["alpacaKey"] or not cfg["alpacaSecret"]:
        return {
            "ok": False,
            "message": "Alpaca API keys not configured",
            "stockFeed": None,
            "optionsFeed": None,
        }
    try:
        q = alpaca_get_quote("SPY", cfg)
        _, opt_feed = alpaca_fetch_options_pages(
            "SPY",
            cfg,
            {
                "expiration_date_gte": datetime.date.today().isoformat(),
                "strike_price_gte": round(q["spot"] * 0.98, 2),
                "strike_price_lte": round(q["spot"] * 1.02, 2),
                "limit": 20,
            },
            max_pages=1,
        )
        return {
            "ok": True,
            "stockFeed": q["feed"],
            "optionsFeed": opt_feed,
            "message": f"Connected ({q['feed'].upper()} stocks · {opt_feed.upper()} options) — SPY ${q['spot']:.2f}",
        }
    except Exception as e:
        return {
            "ok": False,
            "stockFeed": None,
            "optionsFeed": None,
            "message": str(e),
        }


# ---------------------------------------------------------------------------
# HTTP SERVER HANDLER
# ---------------------------------------------------------------------------

class OptVizHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

    def send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            super().do_GET()
            return

        qs = urllib.parse.parse_qs(parsed.query)
        cfg = load_config()

        try:
            if parsed.path == "/api/config":
                self.send_json(200, public_config(cfg))
                return

            if parsed.path == "/api/positions":
                self.send_json(200, {"positions": load_positions()})
                return

            if parsed.path == "/api/test":
                self.send_json(200, test_alpaca(cfg))
                return

            if parsed.path == "/api/quote":
                sym = (qs.get("symbol") or [""])[0].strip().upper()
                if not sym:
                    self.send_json(400, {"error": "Missing symbol parameter"})
                    return
                self.send_json(200, alpaca_get_quote(sym, cfg))
                return

            if parsed.path == "/api/chain":
                sym = (qs.get("symbol") or [""])[0].strip().upper()
                exp = (qs.get("expiration") or [None])[0]
                if not sym:
                    self.send_json(400, {"error": "Missing symbol parameter"})
                    return
                self.send_json(200, alpaca_get_chain(sym, cfg, exp))
                return

            if parsed.path == "/api/history":
                sym = (qs.get("symbol") or [""])[0].strip().upper()
                tf = (qs.get("timeframe") or ["1M_LIVE"])[0].strip().upper()
                exp = (qs.get("expiration") or [None])[0]
                strikes_n = int((qs.get("strikes") or ["19"])[0] or "19")
                session_date = (qs.get("date") or [None])[0]
                if not sym:
                    self.send_json(400, {"error": "Missing symbol parameter"})
                    return
                self.send_json(200, alpaca_get_history(sym, cfg, tf, exp, strikes_n, session_date))
                return

            self.send_json(404, {"error": f"Unknown API endpoint: {parsed.path}"})
        except Exception as e:
            self.send_json(502, {"error": str(e)})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path not in ("/api/config", "/api/positions"):
            self.send_json(404, {"error": "Not found"})
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            body = json.loads(raw)
            if parsed.path == "/api/positions":
                positions = body.get("positions") if isinstance(body, dict) else body
                if not isinstance(positions, list):
                    self.send_json(400, {"error": "positions must be a list"})
                    return
                saved = save_positions(positions)
                self.send_json(200, {"positions": saved})
                return

            updated = save_config(body if isinstance(body, dict) else {})
            self.send_json(200, public_config(updated))
        except Exception as e:
            self.send_json(400, {"error": str(e)})

    def log_message(self, format: str, *args: Any) -> None:
        sys.stderr.write("[OptViz] %s - %s\n" % (self.address_string(), format % args))


def main() -> None:
    port = int(os.environ.get("PORT", "8765"))
    server = ThreadingHTTPServer(("127.0.0.1", port), OptVizHandler)
    print(f"OptViz server running at http://127.0.0.1:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
