/**
 * OptViz Live Market Data Client (Alpaca SIP Stocks + OPRA Options)
 * Dual-mode:
 *  - Local proxy mode: when served by local server.py (/api/config reachable)
 *  - Direct browser mode (GitHub Pages / static hosting): calls https://data.alpaca.markets
 *    directly from the browser using keys stored ONLY in the user's own localStorage.
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const CFG_LS_KEY = 'optviz_alpaca_cfg_v1';
  const OCC_RE = /^([A-Z0-9.\-]{1,6})(\d{6})([CP])(\d{8})$/;

  const marketState = {
    mode: 'direct', // 'proxy' | 'direct'
    config: null,
    symbol: null,
    chain: null,
    chainOpen: false,
    nearAtmOnly: true,
    loading: false,
    refreshTimer: null,
    refreshSeconds: 0,
  };

  // -------------------------------------------------------------------------
  // HELPERS (OCC parsing, DTE, IV fallback solver)
  // -------------------------------------------------------------------------

  function maskKey(val) {
    if (!val) return '';
    if (val.length <= 8) return val.slice(0, 2) + '...' + val.slice(-2);
    return val.slice(0, 4) + '...' + val.slice(-4);
  }

  function todayIso() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function normalizeDate(expStr) {
    const clean = String(expStr || '').trim().replace(/-/g, '');
    if (clean.length === 8 && /^\d+$/.test(clean)) {
      return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
    }
    return String(expStr || '').trim();
  }

  function calcDte(expStr) {
    const norm = normalizeDate(expStr);
    const p = norm.split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return 0;
    const expUtc = Date.UTC(p[0], p[1] - 1, p[2], 21, 0, 0);
    const diffDays = (expUtc - Date.now()) / (1000 * 60 * 60 * 24);
    if (diffDays <= 0) return 0;
    if (diffDays < 1) return Number(Math.max(0.02, diffDays).toFixed(3));
    return Number(diffDays.toFixed(2));
  }

  function parseOccSymbol(sym) {
    const m = OCC_RE.exec(String(sym || '').trim().toUpperCase());
    if (!m) return null;
    const [, root, yymmdd, cp, strikeRaw] = m;
    const expiration = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
    return {
      root,
      expiration,
      right: cp === 'C' ? 'call' : 'put',
      strike: parseInt(strikeRaw, 10) / 1000,
    };
  }

  function solveImpliedVolPct(right, S, K, dte, rPct, qPct, targetPrice) {
    const M = global.OptViz.Math;
    const T = Math.max(dte, 0.25) / 365;
    const r = rPct / 100;
    const q = qPct / 100;
    const intrinsic = right === 'call' ? Math.max(S - K, 0) : Math.max(K - S, 0);
    if (!targetPrice || targetPrice <= intrinsic + 0.005) return null;

    let lo = 0.01;
    let hi = 3.5;
    for (let i = 0; i < 28; i++) {
      const mid = 0.5 * (lo + hi);
      const p = M.priceLeg({ type: right, S, K, T, sigma: mid, r, q }).price;
      if (p < targetPrice) lo = mid;
      else hi = mid;
    }
    return Number((0.5 * (lo + hi) * 100).toFixed(2));
  }

  // -------------------------------------------------------------------------
  // DIRECT BROWSER ALPACA CLIENT (used on GitHub Pages / static hosting)
  // -------------------------------------------------------------------------

  function loadLocalBrowserConfig() {
    let saved = {};
    try {
      const raw = localStorage.getItem(CFG_LS_KEY);
      if (raw) saved = JSON.parse(raw) || {};
    } catch (_) {}
    return {
      alpacaKey: (saved.alpacaKey || '').trim(),
      alpacaSecret: (saved.alpacaSecret || '').trim(),
      alpacaStockFeed: saved.alpacaStockFeed || 'sip',
      alpacaOptionsFeed: saved.alpacaOptionsFeed || 'opra',
    };
  }

  function saveLocalBrowserConfig(updates) {
    const cur = loadLocalBrowserConfig();
    if (updates.clearAlpaca) {
      cur.alpacaKey = '';
      cur.alpacaSecret = '';
    } else {
      if (updates.alpacaKey != null && String(updates.alpacaKey).trim() !== '') {
        cur.alpacaKey = String(updates.alpacaKey).trim();
      }
      if (updates.alpacaSecret != null && String(updates.alpacaSecret).trim() !== '' && updates.alpacaSecret !== '********') {
        cur.alpacaSecret = String(updates.alpacaSecret).trim();
      }
    }
    if (updates.alpacaStockFeed) cur.alpacaStockFeed = updates.alpacaStockFeed;
    if (updates.alpacaOptionsFeed) cur.alpacaOptionsFeed = updates.alpacaOptionsFeed;

    try {
      localStorage.setItem(CFG_LS_KEY, JSON.stringify(cur));
    } catch (_) {}

    return {
      alpacaConfigured: Boolean(cur.alpacaKey && cur.alpacaSecret),
      alpacaKeyMasked: maskKey(cur.alpacaKey),
      alpacaStockFeed: cur.alpacaStockFeed,
      alpacaOptionsFeed: cur.alpacaOptionsFeed,
    };
  }

  async function directAlpacaJson(url) {
    const cfg = loadLocalBrowserConfig();
    if (!cfg.alpacaKey || !cfg.alpacaSecret) {
      throw new Error('Alpaca API key & secret not entered yet. Click "Alpaca SIP" to add your keys in this browser.');
    }
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        'APCA-API-KEY-ID': cfg.alpacaKey,
        'APCA-API-SECRET-KEY': cfg.alpacaSecret,
        Accept: 'application/json',
      },
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {}
    if (!resp.ok) {
      const msg = (data && (data.message || data.error)) || text.slice(0, 220) || resp.statusText;
      throw new Error(`HTTP ${resp.status} from Alpaca: ${msg}`);
    }
    return data;
  }

  async function directAlpacaQuote(symbol) {
    const sym = symbol.trim().toUpperCase();
    const cfg = loadLocalBrowserConfig();
    const feeds = [cfg.alpacaStockFeed];
    if (!feeds.includes('iex')) feeds.push('iex');

    let data = null;
    let usedFeed = feeds[0];
    let lastErr = null;

    for (const feed of feeds) {
      const url = `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(sym)}/snapshot?feed=${encodeURIComponent(feed)}`;
      try {
        data = await directAlpacaJson(url);
        usedFeed = feed;
        break;
      } catch (err) {
        lastErr = err;
        const msg = err.message.toLowerCase();
        if (msg.includes('403') || msg.includes('422') || msg.includes('subscription')) {
          continue;
        }
        throw err;
      }
    }

    if (!data || typeof data !== 'object') {
      throw new Error(lastErr ? lastErr.message : `No stock snapshot returned for ${sym}`);
    }

    const latestTrade = data.latestTrade || {};
    const latestQuote = data.latestQuote || {};
    const dailyBar = data.dailyBar || {};
    const prevBar = data.prevDailyBar || {};

    const bid = Number(latestQuote.bp || 0);
    const ask = Number(latestQuote.ap || 0);
    const tradeP = Number(latestTrade.p || 0);
    const closeP = Number(dailyBar.c || 0);
    const prevClose = Number(prevBar.c || 0);

    const spot = tradeP || (bid > 0 && ask > 0 ? (bid + ask) / 2 : 0) || closeP || prevClose;
    if (spot <= 0) throw new Error(`Alpaca returned no usable price for ${sym}.`);

    const change = prevClose > 0 ? spot - prevClose : 0;
    const changePct = prevClose > 0 ? (change / prevClose) * 100 : 0;

    return {
      provider: 'alpaca',
      feed: usedFeed,
      symbol: sym,
      spot: Number(spot.toFixed(4)),
      bid: bid ? Number(bid.toFixed(4)) : null,
      ask: ask ? Number(ask.toFixed(4)) : null,
      prevClose: prevClose ? Number(prevClose.toFixed(4)) : null,
      change: Number(change.toFixed(4)),
      changePct: Number(changePct.toFixed(2)),
      timestamp: latestTrade.t || latestQuote.t || new Date().toISOString(),
    };
  }

  function parseAlpacaSnapshots(snapshots) {
    const out = [];
    for (const [occ, snap] of Object.entries(snapshots || {})) {
      const parsed = parseOccSymbol(occ);
      if (!parsed) continue;
      const q = snap.latestQuote || {};
      const tr = snap.latestTrade || {};
      const gr = snap.greeks || {};

      const bid = Number(q.bp || 0);
      const ask = Number(q.ap || 0);
      const last = Number(tr.p || 0);
      const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : last || ask || bid;
      const ivRaw = snap.impliedVolatility;

      out.push({
        symbol: occ,
        expiration: parsed.expiration,
        dte: calcDte(parsed.expiration),
        strike: parsed.strike,
        right: parsed.right,
        bid: bid > 0 ? Number(bid.toFixed(4)) : 0,
        ask: ask > 0 ? Number(ask.toFixed(4)) : 0,
        mid: mid > 0 ? Number(mid.toFixed(4)) : 0,
        last: last > 0 ? Number(last.toFixed(4)) : 0,
        iv: ivRaw != null ? Number((Number(ivRaw) * 100).toFixed(2)) : null,
        delta: gr.delta != null ? Number(Number(gr.delta).toFixed(4)) : null,
        gamma: gr.gamma != null ? Number(Number(gr.gamma).toFixed(5)) : null,
        theta: gr.theta != null ? Number(Number(gr.theta).toFixed(4)) : null,
        vega: gr.vega != null ? Number(Number(gr.vega).toFixed(4)) : null,
        rho: gr.rho != null ? Number(Number(gr.rho).toFixed(4)) : null,
      });
    }
    return out;
  }

  async function directAlpacaOptionsPages(symbol, params, maxPages = 2) {
    const sym = symbol.trim().toUpperCase();
    const cfg = loadLocalBrowserConfig();
    const feeds = [cfg.alpacaOptionsFeed];
    if (!feeds.includes('indicative')) feeds.push('indicative');

    let lastErr = null;
    for (const feed of feeds) {
      const contracts = [];
      let pageToken = null;
      try {
        for (let page = 0; page < maxPages; page++) {
          const qs = new URLSearchParams();
          Object.entries(params).forEach(([k, v]) => {
            if (v != null) qs.set(k, String(v));
          });
          qs.set('feed', feed);
          qs.set('limit', String(params.limit || 1000));
          if (pageToken) qs.set('page_token', pageToken);

          const url = `https://data.alpaca.markets/v1beta1/options/snapshots/${encodeURIComponent(sym)}?${qs.toString()}`;
          const data = await directAlpacaJson(url);
          if (!data || typeof data !== 'object') break;
          contracts.push(...parseAlpacaSnapshots(data.snapshots));
          pageToken = data.next_page_token;
          if (!pageToken) break;
        }
        return { contracts, feed };
      } catch (err) {
        lastErr = err;
        const msg = err.message.toLowerCase();
        if (msg.includes('403') || msg.includes('422') || msg.includes('subscription')) {
          continue;
        }
        throw err;
      }
    }
    throw new Error(lastErr ? lastErr.message : `Failed to fetch Alpaca option chain for ${sym}`);
  }

  async function directAlpacaChain(symbol, expiration = null) {
    const quote = await directAlpacaQuote(symbol);
    const spot = quote.spot;
    const today = todayIso();

    let res = await directAlpacaOptionsPages(
      symbol,
      {
        expiration_date_gte: today,
        strike_price_gte: (spot * 0.94).toFixed(2),
        strike_price_lte: (spot * 1.06).toFixed(2),
        limit: 1000,
      },
      2
    );
    let optFeed = res.feed;
    let expirations = Array.from(new Set(res.contracts.map((c) => c.expiration))).sort();

    if (expirations.length === 0) {
      res = await directAlpacaOptionsPages(symbol, { expiration_date_gte: today, limit: 1000 }, 1);
      optFeed = res.feed;
      expirations = Array.from(new Set(res.contracts.map((c) => c.expiration))).sort();
    }

    let selectedExp = expiration ? normalizeDate(expiration) : null;
    if (selectedExp && expirations.length > 0 && !expirations.includes(selectedExp)) {
      const targetDte = calcDte(selectedExp);
      selectedExp = expirations.reduce((best, cur) =>
        Math.abs(calcDte(cur) - targetDte) < Math.abs(calcDte(best) - targetDte) ? cur : best
      );
    } else if (!selectedExp && expirations.length > 0) {
      const preferred = expirations.filter((e) => calcDte(e) >= 7);
      selectedExp = preferred.length > 0 ? preferred[0] : expirations[0];
    }

    let contracts = [];
    if (selectedExp) {
      const full = await directAlpacaOptionsPages(
        symbol,
        {
          expiration_date: selectedExp,
          strike_price_gte: (spot * 0.65).toFixed(2),
          strike_price_lte: (spot * 1.35).toFixed(2),
          limit: 1000,
        },
        2
      );
      contracts = full.contracts;
      optFeed = full.feed;
    }

    contracts.sort((a, b) => a.strike - b.strike || (a.right === 'call' ? -1 : 1));
    return {
      ...quote,
      optionsFeed: optFeed,
      expirations: expirations.slice(0, 24),
      selectedExpiration: selectedExp,
      contracts,
    };
  }

  async function directAlpacaHistory(
    symbol,
    timeframeKey = '1M_LIVE',
    expiration = null,
    strikeCount = 19,
    sessionDate = null
  ) {
    const sym = symbol.trim().toUpperCase();
    const cfg = loadLocalBrowserConfig();
    const chain = await directAlpacaChain(sym, expiration);
    const spot = chain.spot;

    const tfMap = {
      '1M_30': { barTf: '1Min', lookbackDays: 4, keepSessions: 1, maxBars: 390 },
      '1M_LIVE': { barTf: '1Min', lookbackDays: 4, keepSessions: 1, maxBars: 390 },
      '1D': { barTf: '5Min', lookbackDays: 6, keepSessions: 1, maxBars: 120 },
      '15M': { barTf: '15Min', lookbackDays: 7, keepSessions: 2, maxBars: 120 },
      '5D': { barTf: '30Min', lookbackDays: 12, keepSessions: 5, maxBars: 160 },
      '1M': { barTf: '1Hour', lookbackDays: 36, keepSessions: 22, maxBars: 180 },
      '3M': { barTf: '1Day', lookbackDays: 100, keepSessions: 66, maxBars: 120 },
    };
    const tfNorm = timeframeKey.toUpperCase();
    const tfCfg = tfMap[tfNorm] || tfMap['1M_LIVE'];

    const todayStr = todayIso();
    const normDate = sessionDate ? normalizeDate(sessionDate) : null;
    const isHistoricalDay = Boolean(
      normDate &&
        normDate.length === 10 &&
        normDate < todayStr &&
        (tfNorm === '1M_30' || tfNorm === '1M_LIVE' || tfNorm === '1D' || tfNorm === '15M')
    );

    const now = new Date();
    let startIso, endIso;
    if (isHistoricalDay) {
      startIso = `${normDate}T13:00:00Z`;
      endIso = `${normDate}T21:15:00Z`;
    } else {
      const startDt = new Date(now.getTime() - tfCfg.lookbackDays * 24 * 60 * 60 * 1000);
      startIso = startDt.toISOString();
      endIso = now.toISOString();
    }

    // 1. Underlying stock bars
    const feeds = [cfg.alpacaStockFeed];
    if (!feeds.includes('iex')) feeds.push('iex');
    let stockBars = [];
    let usedFeed = feeds[0];
    let lastErr = null;

    for (const feed of feeds) {
      const qs = new URLSearchParams({
        timeframe: tfCfg.barTf,
        start: startIso,
        end: endIso,
        feed,
        adjustment: 'raw',
        limit: '1000',
        sort: isHistoricalDay ? 'asc' : 'desc',
      });
      const url = `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(sym)}/bars?${qs.toString()}`;
      try {
        const data = await directAlpacaJson(url);
        const bars = (data && data.bars) || [];
        if (bars.length > 0) {
          stockBars = isHistoricalDay ? bars : bars.slice().reverse();
          usedFeed = feed;
          break;
        }
      } catch (err) {
        lastErr = err;
        const msg = err.message.toLowerCase();
        if (msg.includes('403') || msg.includes('422') || msg.includes('subscription')) continue;
        throw err;
      }
    }

    if (!stockBars.length) {
      if (isHistoricalDay) {
        throw new Error(`No trading bars found for ${sym} on ${normDate} (weekend or market holiday).`);
      }
      throw new Error(lastErr ? lastErr.message : `No historical stock bars returned for ${sym} (${timeframeKey})`);
    }

    if (isHistoricalDay) {
      const month = parseInt(normDate.slice(5, 7), 10) || 1;
      const rthStart = month >= 4 && month <= 10 ? '13:30' : '14:30';
      const rthEnd = month >= 4 && month <= 10 ? '20:05' : '21:05';
      const rth = stockBars.filter((b) => {
        const hm = String(b.t || '').slice(11, 16);
        return hm >= rthStart && hm <= rthEnd;
      });
      if (rth.length >= 2) stockBars = rth;
    } else if (tfNorm === '1M_30' || tfNorm === '1M_LIVE' || tfNorm === '1D' || tfNorm === '15M' || tfNorm === '5D') {
      const dates = Array.from(new Set(stockBars.map((b) => String(b.t || '').slice(0, 10)))).sort();
      const keep = new Set(dates.slice(-tfCfg.keepSessions));
      stockBars = stockBars.filter((b) => keep.has(String(b.t || '').slice(0, 10)));
      if ((tfNorm === '1M_30' || tfNorm === '1M_LIVE' || tfNorm === '1D' || tfNorm === '15M') && stockBars.length) {
        const month = parseInt(String(stockBars[stockBars.length - 1].t || '2026-01-01').slice(5, 7), 10) || 1;
        const rthStart = month >= 4 && month <= 10 ? '13:30' : '14:30';
        const rthEnd = month >= 4 && month <= 10 ? '20:05' : '21:05';
        const rth = stockBars.filter((b) => {
          const hm = String(b.t || '').slice(11, 16);
          return hm >= rthStart && hm <= rthEnd;
        });
        if (rth.length >= 2) stockBars = rth;
      }
    }

    if (stockBars.length > tfCfg.maxBars) {
      stockBars = stockBars.slice(-tfCfg.maxBars);
    }

    const refSpot = isHistoricalDay ? Number(stockBars[stockBars.length - 1].c) : spot;
    const actualSessionDate = String(stockBars[stockBars.length - 1].t || '').slice(0, 10);

    // 2. Pick N strikes closest to refSpot
    const byStrike = new Map();
    (chain.contracts || []).forEach((c) => {
      if (!byStrike.has(c.strike)) byStrike.set(c.strike, { strike: c.strike, call: null, put: null });
      const row = byStrike.get(c.strike);
      if (c.right === 'call') row.call = c;
      else row.put = c;
    });

    let allStrikes = Array.from(byStrike.keys()).sort((a, b) => a - b);
    const nStrikes = Math.max(5, Math.min(25, strikeCount));
    if (allStrikes.length > nStrikes) {
      allStrikes = [...allStrikes].sort((a, b) => Math.abs(a - refSpot) - Math.abs(b - refSpot)).slice(0, nStrikes).sort((a, b) => a - b);
    }

    const occSyms = [];
    allStrikes.forEach((k) => {
      const r = byStrike.get(k);
      if (r.call) occSyms.push(r.call.symbol);
      if (r.put) occSyms.push(r.put.symbol);
    });

    // 3. Bulk-fetch historical option bars
    const optBarsMap = {};
    if (occSyms.length && stockBars.length) {
      try {
        let pageToken = null;
        for (let p = 0; p < 3; p++) {
          const qs = new URLSearchParams({
            symbols: occSyms.join(','),
            timeframe: tfCfg.barTf,
            start: stockBars[0].t,
            end: stockBars[stockBars.length - 1].t,
            limit: '10000',
            sort: 'asc',
          });
          if (pageToken) qs.set('page_token', pageToken);
          const url = `https://data.alpaca.markets/v1beta1/options/bars?${qs.toString()}`;
          const odata = await directAlpacaJson(url);
          if (!odata || typeof odata !== 'object') break;
          for (const [osym, obars] of Object.entries(odata.bars || {})) {
            if (!optBarsMap[osym]) optBarsMap[osym] = [];
            optBarsMap[osym].push(...(obars || []));
          }
          pageToken = odata.next_page_token;
          if (!pageToken) break;
        }
      } catch (_) {}
    }

    const strikes = allStrikes.map((k) => {
      const r = byStrike.get(k);
      const mapBars = (arr) =>
        (arr || []).map((b) => ({
          t: b.t,
          o: b.o != null ? b.o : b.c,
          h: b.h != null ? b.h : b.c,
          l: b.l != null ? b.l : b.c,
          c: b.c,
          v: b.v || 0,
        }));
      return {
        strike: k,
        call: r.call ? { ...r.call, bars: mapBars(optBarsMap[r.call.symbol]) } : null,
        put: r.put ? { ...r.put, bars: mapBars(optBarsMap[r.put.symbol]) } : null,
      };
    });

    return {
      provider: 'alpaca',
      feed: usedFeed,
      optionsFeed: chain.optionsFeed || cfg.alpacaOptionsFeed,
      symbol: sym,
      spot: isHistoricalDay ? refSpot : spot,
      liveSpot: spot,
      isHistoricalDay,
      sessionDate: actualSessionDate,
      prevClose: chain.prevClose,
      change: chain.change || 0,
      changePct: chain.changePct || 0,
      timeframe: timeframeKey.toUpperCase(),
      barTimeframe: tfCfg.barTf,
      expirations: chain.expirations || [],
      selectedExpiration: chain.selectedExpiration,
      stockBars: stockBars.map((b) => ({
        t: b.t,
        o: b.o != null ? b.o : b.c,
        h: b.h != null ? b.h : b.c,
        l: b.l != null ? b.l : b.c,
        c: b.c,
        v: b.v || 0,
      })),
      strikes,
    };
  }

  async function directTestAlpaca() {
    const cfg = loadLocalBrowserConfig();
    if (!cfg.alpacaKey || !cfg.alpacaSecret) {
      return { ok: false, message: 'Alpaca API keys not configured yet', stockFeed: null, optionsFeed: null };
    }
    try {
      const q = await directAlpacaQuote('SPY');
      const opt = await directAlpacaOptionsPages(
        'SPY',
        {
          expiration_date_gte: todayIso(),
          strike_price_gte: (q.spot * 0.98).toFixed(2),
          strike_price_lte: (q.spot * 1.02).toFixed(2),
          limit: 20,
        },
        1
      );
      return {
        ok: true,
        stockFeed: q.feed,
        optionsFeed: opt.feed,
        message: `Connected (${q.feed.toUpperCase()} stocks · ${opt.feed.toUpperCase()} options) — SPY $${q.spot.toFixed(2)}`,
      };
    } catch (err) {
      return { ok: false, message: err.message, stockFeed: null, optionsFeed: null };
    }
  }

  // -------------------------------------------------------------------------
  // UNIFIED PROXY / DIRECT DISPATCHER
  // -------------------------------------------------------------------------

  async function proxyFetch(path, options = {}) {
    const resp = await fetch(path, options);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Request failed (HTTP ${resp.status})`);
    }
    return data;
  }

  async function fetchQuote(symbol) {
    if (marketState.mode === 'proxy') {
      return proxyFetch('/api/quote?symbol=' + encodeURIComponent(symbol));
    }
    return directAlpacaQuote(symbol);
  }

  async function fetchChain(symbol, expiration = null) {
    if (marketState.mode === 'proxy') {
      const qs = new URLSearchParams({ symbol: symbol.trim().toUpperCase() });
      if (expiration) qs.set('expiration', expiration);
      return proxyFetch('/api/chain?' + qs.toString());
    }
    return directAlpacaChain(symbol, expiration);
  }

  async function fetchHistory(
    symbol,
    timeframe = '1M_LIVE',
    expiration = null,
    strikes = 19,
    sessionDate = null
  ) {
    if (marketState.mode === 'proxy') {
      const qs = new URLSearchParams({
        symbol: symbol.trim().toUpperCase(),
        timeframe: timeframe.toUpperCase(),
        strikes: String(strikes),
      });
      if (expiration) qs.set('expiration', expiration);
      if (sessionDate) qs.set('date', sessionDate);
      return proxyFetch('/api/history?' + qs.toString());
    }
    return directAlpacaHistory(symbol, timeframe, expiration, strikes, sessionDate);
  }

  async function saveConfig(payload) {
    if (marketState.mode === 'proxy') {
      return proxyFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }
    return saveLocalBrowserConfig(payload);
  }

  async function testConnection() {
    if (marketState.mode === 'proxy') {
      return proxyFetch('/api/test');
    }
    return directTestAlpaca();
  }

  // -------------------------------------------------------------------------
  // UI STATE & RENDERING
  // -------------------------------------------------------------------------

  function setStatus(msg, tone = '') {
    const el = $('marketStatusMsg');
    if (!el) return;
    el.textContent = msg;
    el.className = 'market-status-msg' + (tone ? ' ' + tone : '');
  }

  function updateSourceDot(cfg, testResult = null) {
    const dot = $('sourceStatusDot');
    if (!dot) return;
    if (testResult) {
      dot.className = 'status-dot ' + (testResult.ok ? 'online' : 'error');
      return;
    }
    if (cfg && cfg.alpacaConfigured) {
      dot.className = 'status-dot online';
    } else {
      dot.className = 'status-dot';
    }
  }

  async function loadConfig() {
    const isLocalHost =
      window.location.protocol !== 'file:' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');

    if (isLocalHost) {
      try {
        const cfg = await proxyFetch('/api/config');
        marketState.mode = 'proxy';
        marketState.config = cfg;
        updateSourceDot(cfg);
        if (cfg.alpacaConfigured) {
          setStatus(
            `Ready · Alpaca ${cfg.alpacaStockFeed.toUpperCase()} stocks & ${cfg.alpacaOptionsFeed.toUpperCase()} options · Enter a ticker`
          );
        } else {
          setStatus('Click "Alpaca SIP" to enter your Alpaca API Key & Secret');
        }
        return cfg;
      } catch (_) {
        // Fallback smoothly to direct browser mode if served by a static server
      }
    }

    marketState.mode = 'direct';
    const raw = loadLocalBrowserConfig();
    const cfg = {
      alpacaConfigured: Boolean(raw.alpacaKey && raw.alpacaSecret),
      alpacaKeyMasked: maskKey(raw.alpacaKey),
      alpacaStockFeed: raw.alpacaStockFeed,
      alpacaOptionsFeed: raw.alpacaOptionsFeed,
    };
    marketState.config = cfg;
    updateSourceDot(cfg);

    if (cfg.alpacaConfigured) {
      setStatus(
        `Ready (Browser Direct) · Alpaca ${cfg.alpacaStockFeed.toUpperCase()} & ${cfg.alpacaOptionsFeed.toUpperCase()} · Enter a ticker`
      );
    } else {
      setStatus('Simulator ready · Optional: click "Alpaca SIP" to add your own keys for live tickers');
    }
    return cfg;
  }

  function openSourcesModal() {
    const cfg = marketState.config || {};
    $('cfgAlpacaKey').value = '';
    $('cfgAlpacaKey').placeholder = cfg.alpacaConfigured
      ? `Saved (${cfg.alpacaKeyMasked})`
      : 'PK...';
    $('cfgAlpacaSecret').value = '';
    $('cfgAlpacaSecret').placeholder = cfg.alpacaConfigured
      ? 'Saved — leave blank to keep'
      : 'Enter Alpaca Secret Key';
    $('cfgAlpacaStockFeed').value = cfg.alpacaStockFeed || 'sip';
    $('cfgAlpacaOptFeed').value = cfg.alpacaOptionsFeed || 'opra';

    const sub = $('sourcesModalSub');
    if (sub) {
      sub.innerHTML =
        marketState.mode === 'proxy'
          ? 'Local proxy mode: keys are saved only to <code>.optviz.local.json</code> on your computer.'
          : 'Browser direct mode: keys are saved <strong>only in this browser’s localStorage</strong> and sent straight to <code>data.alpaca.markets</code> (never stored on GitHub or any server).';
    }

    $('sourcesModal').classList.remove('hidden');
  }

  function closeSourcesModal() {
    $('sourcesModal').classList.add('hidden');
  }

  async function saveSourcesFromModal() {
    const payload = {
      alpacaStockFeed: $('cfgAlpacaStockFeed').value,
      alpacaOptionsFeed: $('cfgAlpacaOptFeed').value,
    };
    const keyVal = $('cfgAlpacaKey').value.trim();
    const secVal = $('cfgAlpacaSecret').value.trim();
    if (keyVal) payload.alpacaKey = keyVal;
    if (secVal) payload.alpacaSecret = secVal;

    const btn = $('btnSaveSources');
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      const saved = await saveConfig(payload);
      marketState.config = saved;
      updateSourceDot(saved);
      setStatus(
        saved.alpacaConfigured
          ? `Saved · Alpaca ${saved.alpacaStockFeed.toUpperCase()} stocks & ${saved.alpacaOptionsFeed.toUpperCase()} options ready.`
          : 'Settings saved (no Alpaca keys set).',
        saved.alpacaConfigured ? 'ok' : ''
      );
      closeSourcesModal();
    } catch (err) {
      setStatus('Could not save settings: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save Settings';
    }
  }

  async function clearKeysFromModal() {
    try {
      const saved = await saveConfig({ clearAlpaca: true });
      marketState.config = saved;
      updateSourceDot(saved);
      $('cfgAlpacaKey').value = '';
      $('cfgAlpacaKey').placeholder = 'PK...';
      $('cfgAlpacaSecret').value = '';
      $('cfgAlpacaSecret').placeholder = 'Enter Alpaca Secret Key';
      $('statusAlpaca').textContent = 'Cleared';
      $('statusAlpaca').className = 'badge neutral';
      setStatus('Alpaca keys cleared from this device.');
    } catch (err) {
      setStatus('Could not clear keys: ' + err.message, 'error');
    }
  }

  async function testSourcesInModal() {
    const payload = {
      alpacaStockFeed: $('cfgAlpacaStockFeed').value,
      alpacaOptionsFeed: $('cfgAlpacaOptFeed').value,
    };
    const keyVal = $('cfgAlpacaKey').value.trim();
    const secVal = $('cfgAlpacaSecret').value.trim();
    if (keyVal) payload.alpacaKey = keyVal;
    if (secVal) payload.alpacaSecret = secVal;

    const btn = $('btnTestSources');
    const stA = $('statusAlpaca');
    btn.disabled = true;
    btn.textContent = 'Testing...';
    stA.textContent = 'Testing...';
    stA.className = 'badge neutral';

    try {
      const saved = await saveConfig(payload);
      marketState.config = saved;

      const res = await testConnection();
      updateSourceDot(saved, res);

      stA.textContent = res.ok
        ? `Connected (${(res.stockFeed || '').toUpperCase()} · ${(res.optionsFeed || '').toUpperCase()})`
        : 'Failed';
      stA.title = res.message;
      stA.className = 'badge ' + (res.ok ? 'live' : 'neutral');

      setStatus(res.message, res.ok ? 'ok' : 'error');
    } catch (err) {
      stA.textContent = 'Error';
      setStatus(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test Connection';
    }
  }

  function updateQuoteBadge(data) {
    const badge = $('liveQuoteBadge');
    badge.classList.remove('hidden');
    $('lqSymbol').textContent = data.symbol;
    $('lqPrice').textContent = '$' + Number(data.spot).toFixed(2);

    const chgEl = $('lqChange');
    if (data.prevClose) {
      const sign = data.change >= 0 ? '+' : '';
      chgEl.textContent = `${sign}${Number(data.change).toFixed(2)} (${sign}${Number(data.changePct).toFixed(2)}%)`;
      chgEl.className = 'mono lq-change ' + (data.change >= 0 ? 'pos' : 'neg');
      chgEl.classList.remove('hidden');
    } else {
      chgEl.classList.add('hidden');
    }

    const stockFeed = (data.feed || 'sip').toUpperCase();
    const optFeed = data.optionsFeed ? ' · ' + data.optionsFeed.toUpperCase() : '';
    $('lqProvider').textContent = `${stockFeed}${optFeed}`;
  }

  function renderChainPanel() {
    const data = marketState.chain;
    if (!data) return;

    $('chainPanelTitle').textContent = `${data.symbol} Options Chain · Spot $${Number(data.spot).toFixed(2)}`;
    const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    $('chainUpdatedAt').textContent = `Updated ${nowStr} (Alpaca ${(data.feed || 'sip').toUpperCase()}/${(data.optionsFeed || 'opra').toUpperCase()})`;
    $('chainCountBadge').textContent = String(data.contracts.length);

    const expWrap = $('expPills');
    expWrap.innerHTML = '';
    (data.expirations || []).forEach((exp) => {
      const dte = calcDte(exp);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'exp-pill' + (exp === data.selectedExpiration ? ' active' : '');
      btn.textContent = `${exp.slice(5)} (${dte}d)`;
      btn.title = `Expiration ${exp} (${dte} DTE)`;
      btn.addEventListener('click', () => loadTicker(data.symbol, exp, { openChain: true }));
      expWrap.appendChild(btn);
    });

    const byStrike = new Map();
    (data.contracts || []).forEach((c) => {
      if (!byStrike.has(c.strike)) {
        byStrike.set(c.strike, { strike: c.strike, call: null, put: null });
      }
      const row = byStrike.get(c.strike);
      if (c.right === 'call') row.call = c;
      else row.put = c;
    });

    let rows = Array.from(byStrike.values()).sort((a, b) => a.strike - b.strike);

    let atmIdx = 0;
    let bestDist = Infinity;
    rows.forEach((r, idx) => {
      const d = Math.abs(r.strike - data.spot);
      if (d < bestDist) {
        bestDist = d;
        atmIdx = idx;
      }
    });

    const atmStrike = rows[atmIdx]?.strike;

    if (marketState.nearAtmOnly && rows.length > 25) {
      const start = Math.max(0, atmIdx - 12);
      const end = Math.min(rows.length, atmIdx + 13);
      rows = rows.slice(start, end);
    }

    const tbody = $('chainTableBody');
    tbody.innerHTML = '';

    if (rows.length === 0) {
      tbody.innerHTML =
        '<tr><td colspan="13" style="text-align:center;padding:18px;color:var(--text-muted)">No option contracts returned for this expiration.</td></tr>';
      return;
    }

    const fmtPx = (v) => (v && v > 0 ? v.toFixed(2) : '—');
    const fmtIv = (v) => (v != null && v > 0 ? v.toFixed(1) + '%' : '—');
    const fmtDelta = (v) => (v != null ? v.toFixed(2) : '—');

    rows.forEach((row) => {
      const tr = document.createElement('tr');
      if (row.strike === atmStrike) tr.className = 'atm-row';

      const c = row.call;
      const p = row.put;
      const callItm = row.strike < data.spot ? ' itm-cell' : '';
      const putItm = row.strike > data.spot ? ' itm-cell' : '';

      const makeBtns = (contract) => {
        if (!contract) return '<td></td>';
        const td = document.createElement('td');
        td.style.textAlign = 'center';
        const wrap = document.createElement('div');
        wrap.className = 'chain-leg-btns';

        const buyBtn = document.createElement('button');
        buyBtn.type = 'button';
        buyBtn.className = 'mini-leg-btn buy';
        buyBtn.textContent = '+';
        buyBtn.title = `Add Long ${contract.right.toUpperCase()} $${contract.strike} leg`;
        buyBtn.addEventListener('click', () => addContractLeg(contract, 1));

        const sellBtn = document.createElement('button');
        sellBtn.type = 'button';
        sellBtn.className = 'mini-leg-btn sell';
        sellBtn.textContent = '−';
        sellBtn.title = `Add Short ${contract.right.toUpperCase()} $${contract.strike} leg`;
        sellBtn.addEventListener('click', () => addContractLeg(contract, -1));

        wrap.append(buyBtn, sellBtn);
        td.appendChild(wrap);
        return td;
      };

      const makeMidCell = (contract, extraCls) => {
        const td = document.createElement('td');
        td.className = (contract ? 'mid-clickable' : '') + extraCls;
        td.textContent = contract ? fmtPx(contract.mid) : '—';
        if (contract) {
          td.title = `Click to load ${data.symbol} ${contract.expiration} $${contract.strike} ${contract.right.toUpperCase()} into visualizer`;
          td.addEventListener('click', () => loadContractIntoVisualizer(contract, 1));
        }
        return td;
      };

      const cell = (txt, cls = '') => {
        const td = document.createElement('td');
        if (cls) td.className = cls.trim();
        td.textContent = txt;
        return td;
      };

      const cBtns = makeBtns(c);
      if (typeof cBtns === 'string') tr.appendChild(cell(''));
      else tr.appendChild(cBtns);
      tr.appendChild(cell(c ? fmtIv(c.iv) : '—', callItm));
      tr.appendChild(cell(c ? fmtDelta(c.delta) : '—', callItm));
      tr.appendChild(cell(c ? fmtPx(c.bid) : '—', callItm));
      tr.appendChild(cell(c ? fmtPx(c.ask) : '—', callItm));
      tr.appendChild(makeMidCell(c, callItm));

      tr.appendChild(cell('$' + (Number.isInteger(row.strike) ? row.strike : row.strike.toFixed(2)), 'strike-cell'));

      tr.appendChild(makeMidCell(p, putItm));
      tr.appendChild(cell(p ? fmtPx(p.bid) : '—', putItm));
      tr.appendChild(cell(p ? fmtPx(p.ask) : '—', putItm));
      tr.appendChild(cell(p ? fmtDelta(p.delta) : '—', putItm));
      tr.appendChild(cell(p ? fmtIv(p.iv) : '—', putItm));
      const pBtns = makeBtns(p);
      if (typeof pBtns === 'string') tr.appendChild(cell(''));
      else tr.appendChild(pBtns);

      tbody.appendChild(tr);
    });
  }

  function resolveContractIv(contract, spot) {
    if (contract.iv != null && contract.iv > 1 && contract.iv < 350) {
      return contract.iv;
    }
    const appState = global.OptViz.App.getState();
    const solved = solveImpliedVolPct(
      contract.right,
      spot,
      contract.strike,
      contract.dte,
      appState.r,
      appState.q,
      contract.mid
    );
    return solved || appState.iv || 32;
  }

  function loadContractIntoVisualizer(contract, side = 1) {
    const data = marketState.chain;
    if (!data) return;
    const ivPct = resolveContractIv(contract, data.spot);
    global.OptViz.App.loadLiveContract({
      symbol: data.symbol,
      spot: data.spot,
      strike: contract.strike,
      dte: contract.dte,
      iv: ivPct,
      right: contract.right,
      side,
      entryPrice: contract.mid > 0 ? contract.mid : null,
      expiration: contract.expiration,
      provider: `Alpaca ${(data.feed || 'sip').toUpperCase()}/${(data.optionsFeed || 'opra').toUpperCase()}`,
    });
    setStatus(
      `Loaded ${data.symbol} ${contract.expiration} $${contract.strike} ${contract.right.toUpperCase()} @ $${contract.mid.toFixed(2)} (IV ${ivPct.toFixed(1)}%)`,
      'ok'
    );
  }

  function addContractLeg(contract, side = 1) {
    const data = marketState.chain;
    if (!data) return;
    const ivPct = resolveContractIv(contract, data.spot);
    global.OptViz.App.addLiveLeg({
      symbol: data.symbol,
      spot: data.spot,
      strike: contract.strike,
      dte: contract.dte,
      iv: ivPct,
      right: contract.right,
      side,
      entryPrice: contract.mid > 0 ? contract.mid : null,
      expiration: contract.expiration,
    });
    setStatus(
      `Added ${side === 1 ? 'LONG' : 'SHORT'} ${data.symbol} $${contract.strike} ${contract.right.toUpperCase()} @ $${contract.mid.toFixed(2)}`,
      'ok'
    );
  }

  async function loadTicker(rawSym, expiration = null, opts = {}) {
    const sym = (rawSym || '').trim().toUpperCase();
    if (!sym) return;
    if (marketState.loading) return;

    marketState.loading = true;
    const btn = $('btnLoadTicker');
    btn.disabled = true;
    btn.textContent = 'Loading...';
    setStatus(`Fetching live Alpaca SIP quote & OPRA chain for ${sym}...`);

    try {
      const data = await fetchChain(sym, expiration);

      marketState.symbol = data.symbol;
      marketState.chain = data;
      $('tickerInput').value = data.symbol;

      updateQuoteBadge(data);
      $('btnToggleChain').classList.remove('hidden');
      $('btnRefreshQuote').classList.remove('hidden');
      $('autoRefreshSelect').classList.remove('hidden');

      if (opts.openChain !== false) {
        marketState.chainOpen = true;
        $('chainPanel').classList.remove('hidden');
      }
      renderChainPanel();

      if (!opts.preservePosition && !expiration) {
        const calls = (data.contracts || []).filter((c) => c.right === 'call' && c.mid > 0);
        if (calls.length > 0) {
          calls.sort((a, b) => Math.abs(a.strike - data.spot) - Math.abs(b.strike - data.spot));
          loadContractIntoVisualizer(calls[0], 1);
        } else {
          global.OptViz.App.updateLiveSpot(data.spot, data.symbol);
          setStatus(`Loaded ${data.symbol} @ $${data.spot.toFixed(2)} (${data.contracts.length} contracts)`, 'ok');
        }
      } else if (opts.preservePosition) {
        global.OptViz.App.updateLiveSpot(data.spot, data.symbol);
        setStatus(`Refreshed ${data.symbol} @ $${data.spot.toFixed(2)}`, 'ok');
      } else {
        setStatus(`Loaded ${data.symbol} ${data.selectedExpiration} chain (${data.contracts.length} contracts)`, 'ok');
      }

      // If user is currently viewing the Multi-Strike Performance Grid, sync live history automatically!
      if (global.OptViz.StrikeGrid && global.OptViz.StrikeGrid.isActive()) {
        global.OptViz.StrikeGrid.loadLiveSymbol(data.symbol, data.selectedExpiration);
      }
    } catch (err) {
      setStatus(err.message, 'error');
      if (err.message.toLowerCase().includes('not entered') || err.message.toLowerCase().includes('not configured')) {
        updateSourceDot(marketState.config, { ok: false });
      }
    } finally {
      marketState.loading = false;
      btn.disabled = false;
      btn.textContent = 'Load Live';
    }
  }

  function setAutoRefresh(sec) {
    if (marketState.refreshTimer) {
      clearInterval(marketState.refreshTimer);
      marketState.refreshTimer = null;
    }
    marketState.refreshSeconds = sec;
    if (sec > 0 && marketState.symbol) {
      marketState.refreshTimer = setInterval(() => {
        if (!marketState.symbol || marketState.loading) return;
        if (global.OptViz.StrikeGrid && global.OptViz.StrikeGrid.isActive()) {
          global.OptViz.StrikeGrid.refreshLiveQuiet();
        } else if (marketState.chainOpen) {
          loadTicker(marketState.symbol, marketState.chain?.selectedExpiration || null, {
            openChain: true,
            preservePosition: true,
          });
        } else {
          fetchQuote(marketState.symbol)
            .then((q) => {
              updateQuoteBadge(q);
              global.OptViz.App.updateLiveSpot(q.spot, q.symbol);
            })
            .catch(() => {});
        }
      }, sec * 1000);
    }
  }

  function bindMarketEvents() {
    $('btnDataSources').addEventListener('click', openSourcesModal);
    $('btnCloseModal').addEventListener('click', closeSourcesModal);
    $('btnCancelModal').addEventListener('click', closeSourcesModal);
    $('sourcesModal').addEventListener('click', (e) => {
      if (e.target === $('sourcesModal')) closeSourcesModal();
    });

    $('btnSaveSources').addEventListener('click', saveSourcesFromModal);
    $('btnTestSources').addEventListener('click', testSourcesInModal);
    if ($('btnClearKeys')) {
      $('btnClearKeys').addEventListener('click', clearKeysFromModal);
    }

    $('tickerForm').addEventListener('submit', (e) => {
      e.preventDefault();
      loadTicker($('tickerInput').value);
    });

    document.querySelectorAll('.ticker-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        $('tickerInput').value = chip.dataset.ticker;
        loadTicker(chip.dataset.ticker);
      });
    });

    $('btnToggleChain').addEventListener('click', () => {
      marketState.chainOpen = !marketState.chainOpen;
      $('chainPanel').classList.toggle('hidden', !marketState.chainOpen);
      if (marketState.chainOpen && marketState.chain) {
        renderChainPanel();
      }
    });

    $('btnCloseChain').addEventListener('click', () => {
      marketState.chainOpen = false;
      $('chainPanel').classList.add('hidden');
    });

    $('chkNearAtm').addEventListener('change', (e) => {
      marketState.nearAtmOnly = e.target.checked;
      renderChainPanel();
    });

    $('btnRefreshQuote').addEventListener('click', () => {
      if (marketState.symbol) {
        if (global.OptViz.StrikeGrid && global.OptViz.StrikeGrid.isActive()) {
          global.OptViz.StrikeGrid.refreshLiveQuiet();
        } else {
          loadTicker(marketState.symbol, marketState.chain?.selectedExpiration || null, {
            openChain: marketState.chainOpen,
            preservePosition: true,
          });
        }
      }
    });

    $('autoRefreshSelect').addEventListener('change', (e) => {
      setAutoRefresh(parseInt(e.target.value, 10) || 0);
    });
  }

  function init() {
    bindMarketEvents();
    return loadConfig();
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Market = {
    init,
    loadTicker,
    fetchChain,
    fetchQuote,
    fetchHistory,
    getSymbol: () => marketState.symbol,
    getConfig: () => marketState.config,
    getMode: () => marketState.mode,
    openSourcesModal,
  };
})(window);
