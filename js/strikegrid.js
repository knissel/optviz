/**
 * OptViz Multi-Strike Options Performance Grid ("Strike Grid View")
 * TradingView-style 3-Column Synchronized Layout:
 *   - Left:   Scrollable ~19-strike Call ladder (148px tall OHLC candlestick / line charts)
 *   - Center: Pinned Underlying Stock chart + Interactive Time Range Scrubber/Zoom Bar + Strike Leverage Bars
 *   - Right:  Scroll-synced ~19-strike Put ladder aligned 1-to-1 with Calls
 *
 * Interactive Controls:
 *  - Drag horizontally on ANY chart (Stock, Call, or Put) to pan smoothly across the day
 *  - Mouse wheel on Center Stock chart (or +/- / Scrubber handles) to zoom candles (20 -> full day)
 *  - Scroll vertically on Calls or Puts to browse all ~19 strikes in lockstep; click Center ATM anytime
 *  - Smooth OPRA-calibrated bridging eliminates double-track jumping on quiet minutes
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function todayIso() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function shiftTradingDay(isoStr, dir) {
    const p = String(isoStr || todayIso()).split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2]);
    do {
      d.setDate(d.getDate() + dir);
    } while (d.getDay() === 0 || d.getDay() === 6);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const res = `${yyyy}-${mm}-${dd}`;
    const today = todayIso();
    return res > today ? today : res;
  }

  function formatShortDate(isoStr) {
    if (!isoStr || isoStr.length < 10) return '';
    const p = isoStr.split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2]);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  const gridState = {
    active: false,
    sourceMode: 'sim', // 'live' | 'sim'
    timeframe: '1M_LIVE', // '1M_LIVE' (1m) | '1D' (5m) | '15M' | '5D' | '1M'
    sessionDate: todayIso(),
    strikeCount: 19,
    chartStyle: 'candles', // 'candles' | 'line'
    chartSize: 'normal', // 'normal' (175px) | 'tall' (240px)
    scaleMode: 'price', // 'price' | 'pct'
    optPricingMode: 'hybrid', // 'hybrid' (OPRA calibrated) | 'bs'
    simPreset: 'rally',
    seed: 42,
    hoverIdx: null, // global index into dataset [0 .. totalN - 1]
    viewStart: 0, // left edge index of visible zoom window
    viewCount: 45, // number of visible bars in zoom window
    loading: false,
    livePayload: null,
    dataset: null,
  };

  let miniCanvasRegistry = [];
  let renderRaf = null;
  let syncingScroll = false;

  // -------------------------------------------------------------------------
  // HELPERS
  // -------------------------------------------------------------------------

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function mulberry32(a) {
    return function () {
      let t = (a += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function gauss(rng) {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  function niceStrikeStep(spot) {
    if (spot < 30) return 1;
    if (spot < 80) return 2.5;
    if (spot < 250) return 5;
    if (spot < 600) return 5;
    return 5;
  }

  function fmtTimeLabel(isoOrDate, tf) {
    const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if (isNaN(d.getTime())) return String(isoOrDate || '');
    if (tf === '1M_30' || tf === '1M_LIVE' || tf === '1D') {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    if (tf === '15M' || tf === '5D') {
      return (
        d.toLocaleDateString([], { month: 'short', day: 'numeric' }) +
        ' ' +
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function fmtAxisPrice(v) {
    if (Math.abs(v) >= 100) return '$' + v.toFixed(1);
    return '$' + v.toFixed(2);
  }

  function tfLabelHuman(tf) {
    const isHist = gridState.sessionDate && gridState.sessionDate < todayIso();
    const dayTag = isHist ? formatShortDate(gridState.sessionDate) : 'Today';
    if (tf === '1M_LIVE' || tf === '1M_30') return `1m · ${dayTag}`;
    if (tf === '1D') return `5m · ${dayTag}`;
    if (tf === '15M') return `15m · ${dayTag}`;
    if (tf === '5D') return '30m (5D)';
    if (tf === '1M') return '1h (1M)';
    return tf;
  }

  function etMinutesFromIso(isoStr) {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return -1;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(d);
      const hh = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10);
      const mm = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
      return (hh === 24 ? 0 : hh) * 60 + mm;
    } catch (_) {
      return d.getHours() * 60 + d.getMinutes();
    }
  }

  function getVisibleSliceBounds() {
    const ds = gridState.dataset;
    const total = ds ? ds.stockCandles.length : 0;
    if (total <= 1) return { start: 0, end: total, count: total, total };
    const minCount = Math.min(total, 18);
    const count = clamp(Math.round(gridState.viewCount), minCount, total);
    const start = clamp(Math.round(gridState.viewStart), 0, Math.max(0, total - count));
    return { start, end: start + count, count, total };
  }

  function setViewport(start, count) {
    const ds = gridState.dataset;
    if (!ds || !ds.stockCandles.length) return;
    const total = ds.stockCandles.length;
    const minCount = Math.min(total, 18);
    const nextCount = clamp(Math.round(count), minCount, total);
    const nextStart = clamp(Math.round(start), 0, Math.max(0, total - nextCount));
    gridState.viewCount = nextCount;
    gridState.viewStart = nextStart;
    updateZoomReadout();
    scheduleRedrawAll();
  }

  function zoomViewportAround(factor, anchorFrac = 0.5) {
    const ds = gridState.dataset;
    if (!ds || !ds.stockCandles.length) return;
    const { start, count, total } = getVisibleSliceBounds();
    const minCount = Math.min(total, 18);
    const nextCount = clamp(Math.round(count * factor), minCount, total);
    if (nextCount === count) return;
    const anchorIdx = start + count * anchorFrac;
    const nextStart = Math.round(anchorIdx - nextCount * anchorFrac);
    setViewport(nextStart, nextCount);
  }

  function resetDefaultViewport(preset = 'auto') {
    const ds = gridState.dataset;
    if (!ds || !ds.stockCandles.length) return;
    const total = ds.stockCandles.length;

    if (preset === 'full') {
      setViewport(0, total);
      return;
    }
    if (preset === 'last45') {
      const c = Math.min(total, 50);
      setViewport(Math.max(0, total - c), c);
      return;
    }
    if (preset === 'open' || preset === 'midday' || preset === 'close') {
      const bounds = { open: [570, 660], midday: [660, 840], close: [840, 965] }[preset];
      let first = -1;
      let last = -1;
      for (let i = 0; i < total; i++) {
        const m = etMinutesFromIso(ds.times[i]);
        if (m >= bounds[0] && m <= bounds[1]) {
          if (first === -1) first = i;
          last = i;
        }
      }
      if (first !== -1 && last - first >= 5) {
        setViewport(first, last - first + 1);
        return;
      }
    }

    // Auto default: show ~48 chunky, high-readability candles right out of the box!
    if (total > 55) {
      if (ds.isHistoricalDay) {
        setViewport(0, Math.min(total, 50)); // Opening 50m — bold wide candles, drag right to pan through day
      } else {
        setViewport(total - 45, 45);
      }
    } else {
      setViewport(0, total);
    }
  }

  function updateZoomReadout() {
    const el = $('gridZoomLabel');
    if (!el || !gridState.dataset) return;
    const { start, end, count, total } = getVisibleSliceBounds();
    const t0 = gridState.dataset.labels[start] || '';
    const t1 = gridState.dataset.labels[Math.max(0, end - 1)] || '';
    el.textContent = `${count}/${total} bars · ${t0} → ${t1}`;
  }

  // -------------------------------------------------------------------------
  // SIMULATED OHLC DATASET (works offline / without API keys)
  // -------------------------------------------------------------------------

  function buildSimulatedDataset() {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();

    const tfMeta = {
      '1M_LIVE': { spanDays: 1, stepMin: 1, nPts: 180 },
      '1D': { spanDays: 1, stepMin: 5, nPts: 78 },
      '15M': { spanDays: 2, stepMin: 15, nPts: 56 },
      '5D': { spanDays: 5, stepMin: 30, nPts: 65 },
      '1M': { spanDays: 22, stepMin: 60, nPts: 66 },
    };
    const meta = tfMeta[gridState.timeframe] || tfMeta['1M_LIVE'];
    const { spanDays, stepMin, nPts } = meta;

    const endSpot = Math.max(5, appState.S || 100);
    const baseIvPct = Math.max(8, appState.iv || 32);
    const r = (appState.r || 4.5) / 100;
    const q = (appState.q || 0) / 100;
    const endDte = Math.max(0.25, appState.dte || 14);

    const presetSeeds = {
      rally: 101,
      selloff: 202,
      v_reversal: 303,
      choppy: 404,
      earnings_gap: 505,
    };
    const seed = gridState.simPreset === 'random' ? gridState.seed : presetSeeds[gridState.simPreset] || 101;
    const rng = mulberry32(seed);

    const tfVol = (baseIvPct / 100) * Math.sqrt(Math.max(spanDays, 0.4) / 252);
    const moveScale = Math.max(0.018, Math.min(0.22, tfVol * 1.45));

    const closesRaw = new Float64Array(nPts);
    let cur = 0;
    const gapIdx = Math.floor(nPts * 0.52);

    for (let i = 0; i < nPts; i++) {
      const u = i / Math.max(1, nPts - 1);
      const noise = gauss(rng) * (moveScale * 0.14);

      if (gridState.simPreset === 'rally') {
        cur += (moveScale * 1.15) / nPts + noise * 0.8 + Math.sin(u * Math.PI * 4) * (moveScale * 0.012);
      } else if (gridState.simPreset === 'selloff') {
        cur += (-moveScale * 1.15) / nPts + noise * 0.85;
      } else if (gridState.simPreset === 'v_reversal') {
        const slope = u < 0.48 ? -moveScale * 2.2 : moveScale * 2.7;
        cur += slope / nPts + noise * 0.7;
      } else if (gridState.simPreset === 'choppy') {
        cur = Math.sin(u * Math.PI * 6) * (moveScale * 0.28) + noise * 1.3;
      } else if (gridState.simPreset === 'earnings_gap') {
        cur += i === gapIdx ? moveScale * 1.15 : noise * 0.45;
      } else {
        cur += noise * 1.25;
      }
      closesRaw[i] = cur;
    }

    const offset = closesRaw[nPts - 1];
    const stockCandles = new Array(nPts);
    const times = new Array(nPts);
    const labels = new Array(nPts);

    const now = new Date();
    let prevClose = Math.max(1, endSpot * Math.exp(closesRaw[0] - offset));

    for (let i = 0; i < nPts; i++) {
      const cl = Math.max(1, endSpot * Math.exp(closesRaw[i] - offset));
      const op = i === 0 ? cl * (1 - gauss(rng) * 0.001) : prevClose;
      const bodyHi = Math.max(op, cl);
      const bodyLo = Math.min(op, cl);
      const wickMag = Math.abs(cl - op) * (0.4 + rng() * 0.8) + cl * (moveScale * 0.035) * rng();
      const hi = bodyHi + wickMag * (0.4 + rng() * 0.6);
      const lo = Math.max(0.5, bodyLo - wickMag * (0.4 + rng() * 0.6));
      const vol = Math.round((40 + rng() * 80) * (gridState.simPreset === 'earnings_gap' && i === gapIdx ? 3.5 : 1));

      stockCandles[i] = {
        o: Number(op.toFixed(2)),
        h: Number(hi.toFixed(2)),
        l: Number(lo.toFixed(2)),
        c: Number(cl.toFixed(2)),
        v: vol,
      };
      prevClose = cl;

      const dt = new Date(now.getTime() - (nPts - 1 - i) * stepMin * 60 * 1000);
      times[i] = dt.toISOString();
      labels[i] = fmtTimeLabel(dt, gridState.timeframe);
    }

    const step = niceStrikeStep(endSpot);
    const atmStrike = Math.round(endSpot / step) * step;
    const half = Math.floor(gridState.strikeCount / 2);
    const strikeList = [];
    for (let k = -half; k <= half; k++) {
      const val = Number((atmStrike + k * step).toFixed(2));
      if (val > 0) strikeList.push(val);
    }

    const strikes = strikeList.map((strike) => {
      const makeSeries = (right) => {
        const candles = new Array(nPts);
        const pctCandles = new Array(nPts);
        let lastDelta = 0;
        let lastIv = baseIvPct;

        const priceAt = (S, dte, sigma) =>
          Math.max(
            0.01,
            Number(
              M.priceLeg({ type: right, S, K: strike, T: dte / 365, sigma, r, q }).price.toFixed(2)
            )
          );

        for (let i = 0; i < nPts; i++) {
          const frac = i / Math.max(1, nPts - 1);
          const barDte = Math.max(0.05, endDte + (1 - frac) * spanDays);
          let barIvPct = baseIvPct;
          if (gridState.simPreset === 'earnings_gap') {
            barIvPct = i < gapIdx ? baseIvPct * (1 + 0.45 * (i / Math.max(1, gapIdx))) : baseIvPct * 0.72;
          }
          const sc = stockCandles[i];
          const moneyness = (strike - sc.c) / sc.c;
          const skewAdj = right === 'put' ? Math.max(0, -moneyness * 14) : Math.max(0, moneyness * 6);
          const sigma = Math.max(0.05, (barIvPct + skewAdj) / 100);

          const po = priceAt(sc.o, barDte, sigma);
          const pc = priceAt(sc.c, barDte, sigma);
          const pHiS = priceAt(sc.h, barDte, sigma);
          const pLoS = priceAt(sc.l, barDte, sigma);

          candles[i] = {
            o: po,
            h: Math.max(po, pc, pHiS, pLoS),
            l: Math.min(po, pc, pHiS, pLoS),
            c: pc,
            v: sc.v,
            isReal: true,
          };
          const mLast = M.priceLeg({ type: right, S: sc.c, K: strike, T: barDte / 365, sigma, r, q });
          lastDelta = mLast.delta;
          lastIv = sigma * 100;
        }

        const baseOpen = Math.max(0.01, candles[0].o);
        for (let i = 0; i < nPts; i++) {
          const c = candles[i];
          pctCandles[i] = {
            o: ((c.o - baseOpen) / baseOpen) * 100,
            h: ((c.h - baseOpen) / baseOpen) * 100,
            l: ((c.l - baseOpen) / baseOpen) * 100,
            c: ((c.c - baseOpen) / baseOpen) * 100,
            v: c.v,
            isReal: c.isReal,
          };
        }

        return {
          symbol: `SIM $${strike}${right === 'call' ? 'C' : 'P'}`,
          strike,
          right,
          dte: endDte,
          expiration: appState.anchorExpDate || '',
          candles,
          pctCandles,
          realCount: nPts,
          open: candles[0].o,
          close: candles[nPts - 1].c,
          delta: lastDelta,
          iv: lastIv,
        };
      };

      return {
        strike,
        isAtm: strike === atmStrike,
        call: makeSeries('call'),
        put: makeSeries('put'),
      };
    });

    strikes.sort((a, b) => b.strike - a.strike);

    const presetNames = {
      rally: 'Simulated · Bull Rally',
      selloff: 'Simulated · Selloff',
      v_reversal: 'Simulated · V-Reversal',
      choppy: 'Simulated · Choppy Range',
      earnings_gap: 'Simulated · Earnings Gap',
      random: 'Simulated · Random Walk',
    };

    return {
      symbol: ($('tickerInput')?.value || '').trim().toUpperCase() || 'SIM',
      isLive: false,
      isHistoricalDay: false,
      feedLabel: `${presetNames[gridState.simPreset] || 'Simulated'} (${tfLabelHuman(gridState.timeframe)})`,
      expiration: appState.anchorExpDate || `${Math.round(endDte)} DTE`,
      expirations: [],
      dteEnd: endDte,
      times,
      labels,
      stockCandles,
      strikes,
    };
  }

  // -------------------------------------------------------------------------
  // LIVE ALPACA SIP + BULK OPRA DATASET (with smooth OPRA-calibrated bridging!)
  // -------------------------------------------------------------------------

  function buildLiveDataset(payload) {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();
    const r = (appState.r || 4.5) / 100;
    const q = (appState.q || 0) / 100;

    const sBars = payload.stockBars || [];
    if (!sBars.length) return buildSimulatedDataset();

    const isHistDay = Boolean(payload.isHistoricalDay);

    const times = sBars.map((b) => b.t);
    const labels = sBars.map((b) => fmtTimeLabel(b.t, payload.timeframe));
    const stockCandles = sBars.map((b) => {
      const o = Number(b.o != null ? b.o : b.c);
      const c = Number(b.c);
      const h = Math.max(o, c, Number(b.h != null ? b.h : c));
      const l = Math.min(o, c, Number(b.l != null ? b.l : c));
      return { o, h, l, c, v: Number(b.v || 0) };
    });

    // Only append live SIP mid-candle tick on Today (never on a historical past day!)
    const lastBar = stockCandles[stockCandles.length - 1];
    const hasLiveTick =
      !isHistDay && payload.spot > 0 && Math.abs(payload.spot - lastBar.c) > 0.005;
    if (hasLiveTick) {
      const liveS = Number(payload.spot);
      times.push(new Date().toISOString());
      labels.push('Live');
      stockCandles.push({
        o: lastBar.c,
        h: Math.max(lastBar.c, liveS),
        l: Math.min(lastBar.c, liveS),
        c: liveS,
        v: 0,
      });
    }

    const nPts = stockCandles.length;
    const stockEpochs = times.map((t) => new Date(t).getTime());
    const expDate = payload.selectedExpiration;
    const expEpoch = expDate
      ? new Date(expDate + 'T21:00:00Z').getTime()
      : stockEpochs[nPts - 1] + 14 * 86400000;

    let atmStrike = null;
    let bestDist = Infinity;
    (payload.strikes || []).forEach((row) => {
      const d = Math.abs(row.strike - payload.spot);
      if (d < bestDist) {
        bestDist = d;
        atmStrike = row.strike;
      }
    });

    const strikes = (payload.strikes || []).map((row) => {
      const buildSide = (cObj, right) => {
        if (!cObj) return null;

        const realMap = new Map();
        (cObj.bars || []).forEach((ob) => {
          const oc = Number(ob.c);
          const oo = Number(ob.o != null ? ob.o : oc);
          const oh = Math.max(oo, oc, Number(ob.h != null ? ob.h : oc));
          const ol = Math.min(oo, oc, Number(ob.l != null ? ob.l : oc));
          realMap.set(new Date(ob.t).getTime(), {
            o: oo,
            h: oh,
            l: ol,
            c: oc,
            v: Number(ob.v || 0),
          });
        });

        const ivPct = cObj.iv && cObj.iv > 1 ? cObj.iv : Math.max(15, appState.iv || 32);
        const sigma = ivPct / 100;

        const bsAt = (S, barDte) =>
          Math.max(
            0.01,
            M.priceLeg({ type: right, S, K: row.strike, T: barDte / 365, sigma, r, q }).price
          );

        // Pass 1: Compute baseline BS OHLC for every minute + locate real OPRA anchors
        const bsArr = new Array(nPts);
        const realIndices = [];
        const realAnchors = new Map();

        for (let i = 0; i < nPts; i++) {
          const ep = stockEpochs[i];
          const sc = stockCandles[i];
          const barDte = Math.max(0.02, (expEpoch - ep) / (1000 * 60 * 60 * 24));
          const po = bsAt(sc.o, barDte);
          const pc = bsAt(sc.c, barDte);
          const pH = bsAt(sc.h, barDte);
          const pL = bsAt(sc.l, barDte);
          bsArr[i] = {
            o: po,
            h: Math.max(po, pc, pH, pL),
            l: Math.min(po, pc, pH, pL),
            c: pc,
          };

          if (gridState.optPricingMode === 'hybrid' && realMap.has(ep)) {
            const rb = realMap.get(ep);
            const ratio = clamp(rb.c / Math.max(0.01, pc), 0.04, 12.0);
            realIndices.push(i);
            realAnchors.set(i, { bar: rb, ratio });
          }
        }

        // Anchor latest bar on Today to live OPRA mid
        if (!isHistDay && gridState.optPricingMode === 'hybrid' && cObj.mid > 0 && !realAnchors.has(nPts - 1)) {
          const midPx = Number(cObj.mid.toFixed(2));
          const prevC = nPts > 1 && realAnchors.has(nPts - 2) ? realAnchors.get(nPts - 2).bar.c : midPx;
          const ratio = clamp(midPx / Math.max(0.01, bsArr[nPts - 1].c), 0.04, 12.0);
          realIndices.push(nPts - 1);
          realAnchors.set(nPts - 1, {
            bar: { o: prevC, h: Math.max(prevC, midPx), l: Math.min(prevC, midPx), c: midPx, v: 0 },
            ratio,
          });
        }

        // Pass 2: Build smooth calibrated series (ZERO double-track jumps between real prints!)
        const candles = new Array(nPts);
        const pctCandles = new Array(nPts);
        let anchorPtr = 0;

        for (let i = 0; i < nPts; i++) {
          if (realAnchors.has(i)) {
            const rb = realAnchors.get(i).bar;
            candles[i] = { ...rb, isReal: true };
          } else if (realIndices.length > 0 && gridState.optPricingMode === 'hybrid') {
            while (anchorPtr < realIndices.length && realIndices[anchorPtr] < i) {
              anchorPtr++;
            }
            let ratio;
            if (anchorPtr === 0) {
              ratio = realAnchors.get(realIndices[0]).ratio;
            } else if (anchorPtr >= realIndices.length) {
              ratio = realAnchors.get(realIndices[realIndices.length - 1]).ratio;
            } else {
              const i0 = realIndices[anchorPtr - 1];
              const i1 = realIndices[anchorPtr];
              const r0 = realAnchors.get(i0).ratio;
              const r1 = realAnchors.get(i1).ratio;
              const t = (i - i0) / Math.max(1, i1 - i0);
              ratio = r0 + (r1 - r0) * t;
            }
            const b = bsArr[i];
            const po = Math.max(0.01, Number((b.o * ratio).toFixed(2)));
            const ph = Math.max(0.01, Number((b.h * ratio).toFixed(2)));
            const pl = Math.max(0.01, Number((b.l * ratio).toFixed(2)));
            const pc = Math.max(0.01, Number((b.c * ratio).toFixed(2)));
            candles[i] = {
              o: po,
              h: Math.max(po, pc, ph),
              l: Math.min(po, pc, pl),
              c: pc,
              v: 0,
              isReal: false,
            };
          } else {
            const b = bsArr[i];
            candles[i] = {
              o: Number(b.o.toFixed(2)),
              h: Number(b.h.toFixed(2)),
              l: Number(b.l.toFixed(2)),
              c: Number(b.c.toFixed(2)),
              v: 0,
              isReal: false,
            };
          }
        }

        const baseOpen = Math.max(0.01, candles[0].o);
        for (let i = 0; i < nPts; i++) {
          const c = candles[i];
          pctCandles[i] = {
            o: ((c.o - baseOpen) / baseOpen) * 100,
            h: ((c.h - baseOpen) / baseOpen) * 100,
            l: ((c.l - baseOpen) / baseOpen) * 100,
            c: ((c.c - baseOpen) / baseOpen) * 100,
            v: c.v,
            isReal: c.isReal,
          };
        }

        const liveDelta =
          cObj.delta != null
            ? cObj.delta
            : M.priceLeg({
                type: right,
                S: payload.spot,
                K: row.strike,
                T: Math.max(0.02, cObj.dte) / 365,
                sigma,
                r,
                q,
              }).delta;

        return {
          symbol: cObj.symbol,
          strike: row.strike,
          right,
          dte: cObj.dte,
          expiration: cObj.expiration,
          candles,
          pctCandles,
          realCount: realMap.size,
          open: candles[0].o,
          close: candles[nPts - 1].c,
          delta: liveDelta,
          iv: ivPct,
          mid: cObj.mid,
        };
      };

      return {
        strike: row.strike,
        isAtm: row.strike === atmStrike,
        call: buildSide(row.call, 'call'),
        put: buildSide(row.put, 'put'),
      };
    });

    strikes.sort((a, b) => b.strike - a.strike);

    const dayLabel = isHistDay && payload.sessionDate ? ` · ${formatShortDate(payload.sessionDate)}` : '';
    return {
      symbol: payload.symbol,
      isLive: true,
      isHistoricalDay: isHistDay,
      sessionDate: payload.sessionDate || gridState.sessionDate,
      feedLabel: `Alpaca ${(payload.feed || 'sip').toUpperCase()} · ${(payload.optionsFeed || 'opra').toUpperCase()} (${payload.barTimeframe}${dayLabel})`,
      expiration: payload.selectedExpiration,
      expirations: payload.expirations || [],
      dteEnd: strikes[0]?.call?.dte ?? strikes[0]?.put?.dte ?? 0.25,
      times,
      labels,
      stockCandles,
      strikes,
    };
  }

  // -------------------------------------------------------------------------
  // SHARED CANDLE & LINE DRAWING PRIMITIVES
  // -------------------------------------------------------------------------

  function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(10, Math.round(rect.width));
    const h = Math.max(10, Math.round(rect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, showOpraDots, plotBottomY) {
    const n = candles.length;
    const stepPx = plotW / Math.max(1, n);
    const bodyW = Math.max(2.6, Math.min(14, stepPx * 0.72));

    const bullCol = isDark ? '#22c55e' : '#059669';
    const bearCol = isDark ? '#fb7185' : '#e11d48';
    const bullEst = isDark ? '#16a34a' : '#10b981';
    const bearEst = isDark ? '#e11d48' : '#f43f5e';

    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const cx = xToPx(i);
      const yO = yToPx(c.o);
      const yC = yToPx(c.c);
      const yH = yToPx(c.h);
      const yL = yToPx(c.l);
      const bull = c.c >= c.o;
      const isEstimated = showOpraDots && c.isReal === false;

      const col = isEstimated ? (bull ? bullEst : bearEst) : bull ? bullCol : bearCol;

      ctx.save();
      // Keep every candle vivid and high-contrast (no dim 48% ghosting!)
      ctx.globalAlpha = isEstimated ? 0.84 : 1.0;

      // Crisp wick
      ctx.beginPath();
      ctx.moveTo(cx, yH);
      ctx.lineTo(cx, yL);
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1.2, Math.min(1.8, bodyW * 0.22));
      ctx.stroke();

      // Solid high-contrast body (min 2px tall so dojis stay clearly visible!)
      const top = Math.min(yO, yC);
      const bh = Math.max(2.0, Math.abs(yC - yO));
      ctx.fillStyle = col;
      ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);

      // Subtle cyan print tick along bottom edge marks actual OPRA trade minutes
      if (showOpraDots && c.isReal && plotBottomY != null) {
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(cx - 1, plotBottomY - 2.5, 2, 2.5);
      }
      ctx.restore();
    }
  }

  function drawLineSeries(ctx, candles, xToPx, yToPx, padTop, plotH, isUp) {
    const n = candles.length;
    const lineCol = isUp ? '#22c55e' : '#fb7185';
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, isUp ? 'rgba(34, 197, 94, 0.30)' : 'rgba(251, 113, 133, 0.30)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    ctx.beginPath();
    ctx.moveTo(xToPx(0), padTop + plotH);
    for (let i = 0; i < n; i++) ctx.lineTo(xToPx(i), yToPx(candles[i].c));
    ctx.lineTo(xToPx(n - 1), padTop + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const px = xToPx(i);
      const py = yToPx(candles[i].c);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = lineCol;
    ctx.lineWidth = 2.4;
    ctx.stroke();
  }

  function drawRightPriceTag(ctx, xRight, py, text, bgColor) {
    ctx.save();
    ctx.font = '700 10.5px "JetBrains Mono", ui-monospace, monospace';
    const tw = ctx.measureText(text).width;
    const bw = Math.max(50, tw + 10);
    const bh = 18;
    ctx.beginPath();
    ctx.roundRect(xRight + 2, py - bh / 2, bw, bh, 4);
    ctx.fillStyle = bgColor;
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, xRight + 7, py + 0.5);
    ctx.restore();
  }

  // -------------------------------------------------------------------------
  // CENTER STOCK CHART + TIME RANGE SCRUBBER BAR
  // -------------------------------------------------------------------------

  function renderCenterStockChart() {
    const canvas = $('gridStockCanvas');
    const ds = gridState.dataset;
    if (!canvas || !ds || !ds.stockCandles.length) return;

    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';

    const { start, end, count: n } = getVisibleSliceBounds();
    const candles = ds.stockCandles.slice(start, end);
    const labels = ds.labels.slice(start, end);
    if (!n) return;

    const pOpen = candles[0].o;
    const pLast = candles[n - 1].c;
    const isUp = pLast >= pOpen;

    const pad = { top: 18, right: 62, bottom: 26, left: 10 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < n; i++) {
      if (candles[i].l < minP) minP = candles[i].l;
      if (candles[i].h > maxP) maxP = candles[i].h;
    }
    const span = Math.max(0.15, maxP - minP);
    minP -= span * 0.1;
    maxP += span * 0.1;

    const xToPx = (i) => pad.left + ((i + 0.5) / Math.max(1, n)) * plotW;
    const yToPx = (val) => pad.top + (1 - (val - minP) / (maxP - minP)) * plotH;

    // Horizontal Y grid & price ticks
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    for (let k = 0; k <= 4; k++) {
      const val = minP + ((maxP - minP) * k) / 4;
      const py = yToPx(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(15, 23, 42, 0.07)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = '#64748b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('$' + val.toFixed(2), pad.left + plotW + 6, py);
    }

    // Strike reference lines inside visible range
    ds.strikes.forEach((row) => {
      if (row.strike < minP || row.strike > maxP) return;
      const py = yToPx(row.strike);
      ctx.save();
      ctx.setLineDash(row.isAtm ? [4, 3] : [2, 4]);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = row.isAtm ? 'rgba(56, 189, 248, 0.65)' : 'rgba(245, 158, 11, 0.30)';
      ctx.lineWidth = row.isAtm ? 1.25 : 1;
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = row.isAtm ? '#38bdf8' : '#f59e0b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('K$' + row.strike, pad.left + 4, py - 7);
    });

    // Volume histogram along bottom 16%
    let maxV = 1;
    for (let i = 0; i < n; i++) if (candles[i].v > maxV) maxV = candles[i].v;
    const barW = Math.max(1.5, (plotW / Math.max(1, n)) * 0.64);
    for (let i = 0; i < n; i++) {
      const bh = (candles[i].v / maxV) * (plotH * 0.16);
      ctx.fillStyle = candles[i].c >= candles[i].o ? 'rgba(16, 185, 129, 0.18)' : 'rgba(244, 63, 94, 0.18)';
      ctx.fillRect(xToPx(i) - barW / 2, pad.top + plotH - bh, barW, bh);
    }

    if (gridState.chartStyle === 'candles') {
      drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, false);
    } else {
      drawLineSeries(ctx, candles, xToPx, yToPx, pad.top, plotH, isUp);
    }

    // X-axis timestamp ticks (start, mid, end of visible window)
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    [0, Math.floor((n - 1) * 0.5), n - 1].forEach((idx, k) => {
      ctx.textAlign = k === 0 ? 'left' : k === 2 ? 'right' : 'center';
      ctx.fillText(labels[idx] || '', xToPx(idx), pad.top + plotH + 7);
    });

    // Synchronized Hover Crosshair & Right-Axis Live Price Pill
    const localHover =
      gridState.hoverIdx != null && gridState.hoverIdx >= start && gridState.hoverIdx < end
        ? gridState.hoverIdx - start
        : null;
    const activeLocal = localHover != null ? localHover : n - 1;
    const ac = candles[activeLocal];
    const hx = xToPx(activeLocal);
    const hy = yToPx(ac.c);

    if (localHover != null) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.moveTo(pad.left, hy);
      ctx.lineTo(pad.left + plotW, hy);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.45)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    drawRightPriceTag(ctx, pad.left + plotW, hy, '$' + ac.c.toFixed(2), ac.c >= ac.o ? '#059669' : '#e11d48');

    const chg = ac.c - pOpen;
    const chgPct = pOpen > 0 ? (chg / pOpen) * 100 : 0;
    const dollarSign = chg >= 0 ? '+$' : '-$';
    const pctSign = chgPct >= 0 ? '+' : '';

    $('gridStockTitle').textContent = `${ds.symbol} Underlying`;
    $('gridStockPrice').textContent = '$' + ac.c.toFixed(2);
    const chgEl = $('gridStockChange');
    chgEl.textContent = `${dollarSign}${Math.abs(chg).toFixed(2)} (${pctSign}${chgPct.toFixed(2)}%)`;
    chgEl.className = 'mono ' + (chg >= 0 ? 'pos' : 'neg');

    const ohlcStr = `O $${ac.o.toFixed(2)}  H $${ac.h.toFixed(2)}  L $${ac.l.toFixed(2)}  C $${ac.c.toFixed(2)}`;
    $('gridTimeLabel').textContent =
      localHover != null
        ? `${labels[activeLocal]} · ${ohlcStr}`
        : `${tfLabelHuman(gridState.timeframe)} · ${ohlcStr}`;
  }

  function renderTimeScrubber() {
    const canvas = $('gridScrubberCanvas');
    const ds = gridState.dataset;
    if (!canvas || !ds || !ds.stockCandles.length) return;

    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';
    const all = ds.stockCandles;
    const total = all.length;

    ctx.clearRect(0, 0, w, h);

    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < total; i++) {
      if (all[i].c < minP) minP = all[i].c;
      if (all[i].c > maxP) maxP = all[i].c;
    }
    const span = Math.max(0.05, maxP - minP);
    const padX = 6;
    const padY = 5;
    const pw = Math.max(10, w - padX * 2);
    const ph = Math.max(6, h - padY * 2);

    // Mini full-session silhouette line
    ctx.beginPath();
    for (let i = 0; i < total; i++) {
      const px = padX + (i / Math.max(1, total - 1)) * pw;
      const py = padY + (1 - (all[i].c - minP) / span) * ph;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.45)' : 'rgba(15, 23, 42, 0.35)';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Highlighted draggable viewport window
    const { start, end } = getVisibleSliceBounds();
    const x0 = padX + (start / Math.max(1, total)) * pw;
    const x1 = padX + (end / Math.max(1, total)) * pw;
    const vw = Math.max(14, x1 - x0);

    // Dim outside regions
    ctx.fillStyle = isDark ? 'rgba(2, 6, 23, 0.55)' : 'rgba(15, 23, 42, 0.12)';
    ctx.fillRect(0, 0, x0, h);
    ctx.fillRect(x0 + vw, 0, w - (x0 + vw), h);

    // Active window tint & edge handles
    ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.fillRect(x0, 1, vw, h - 2);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0, 1, vw, h - 2);

    // Left & right resize grips
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(x0 - 2, h * 0.25, 4, h * 0.5);
    ctx.fillRect(x0 + vw - 2, h * 0.25, 4, h * 0.5);
  }

  // -------------------------------------------------------------------------
  // MINI CALL / PUT CANDLESTICK CHARTS (148px tall, zoomed to active viewport!)
  // -------------------------------------------------------------------------

  function renderMiniChart(entry) {
    const { canvas, series, headerPriceEl, headerPctEl, footerEl } = entry;
    if (!canvas || !series) return;

    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';
    const usePct = gridState.scaleMode === 'pct';

    const { start, end, count: n } = getVisibleSliceBounds();
    const rawSlice = series.candles.slice(start, end);
    const labelSlice = gridState.dataset.labels.slice(start, end);
    if (!n) return;

    // Rebase % Return to the start of the visible window so panning/zooming shows move inside the window!
    const winOpen = Math.max(0.01, rawSlice[0].o);
    const candles = usePct
      ? rawSlice.map((c) => ({
          o: ((c.o - winOpen) / winOpen) * 100,
          h: ((c.h - winOpen) / winOpen) * 100,
          l: ((c.l - winOpen) / winOpen) * 100,
          c: ((c.c - winOpen) / winOpen) * 100,
          v: c.v,
          isReal: c.isReal,
        }))
      : rawSlice;

    const localHover =
      gridState.hoverIdx != null && gridState.hoverIdx >= start && gridState.hoverIdx < end
        ? gridState.hoverIdx - start
        : null;
    const activeLocal = localHover != null ? localHover : n - 1;
    const activeRaw = rawSlice[activeLocal];
    const activePct = ((activeRaw.c - winOpen) / winOpen) * 100;
    const isUp = activePct >= 0;

    headerPriceEl.textContent = '$' + activeRaw.c.toFixed(2);
    headerPctEl.textContent = `${activePct >= 0 ? '+' : ''}${activePct.toFixed(1)}%`;
    headerPctEl.className = 'mini-pct mono ' + (isUp ? 'pos' : 'neg');

    let hiAll = -Infinity;
    let loAll = Infinity;
    for (let i = 0; i < n; i++) {
      if (rawSlice[i].h > hiAll) hiAll = rawSlice[i].h;
      if (rawSlice[i].l < loAll) loAll = rawSlice[i].l;
    }

    if (footerEl) {
      const printStr = gridState.dataset.isLive && series.realCount > 0 ? ` · ${series.realCount} prints` : '';
      footerEl.textContent = `Δ ${(series.delta >= 0 ? '+' : '') + series.delta.toFixed(2)} · IV ${series.iv.toFixed(0)}% · H $${hiAll.toFixed(2)} / L $${loAll.toFixed(2)}${printStr}`;
    }

    const pad = { top: 12, right: 58, bottom: 20, left: 6 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < n; i++) {
      if (candles[i].l < minV) minV = candles[i].l;
      if (candles[i].h > maxV) maxV = candles[i].h;
    }
    if (usePct) {
      minV = Math.min(minV, 0);
      maxV = Math.max(maxV, 0);
    }
    const span = Math.max(0.02, maxV - minV);
    minV -= span * 0.08;
    maxV += span * 0.1;

    const xToPx = (i) => pad.left + ((i + 0.5) / Math.max(1, n)) * plotW;
    const yToPx = (v) => pad.top + (1 - (v - minV) / (maxV - minV)) * plotH;

    // 4 crisp horizontal price guide lines + brighter 11px right-axis price ticks
    const ac = candles[activeLocal];
    const hy = yToPx(ac.c);

    ctx.font = '600 10.5px "JetBrains Mono", ui-monospace, monospace';
    for (let k = 0; k <= 3; k++) {
      const val = minV + ((maxV - minV) * k) / 3;
      const py = yToPx(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(15, 23, 42, 0.09)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (Math.abs(py - hy) > 15) {
        ctx.fillStyle = isDark ? '#cbd5e1' : '#334155';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const lbl = usePct ? `${val >= 0 ? '+' : ''}${val.toFixed(0)}%` : fmtAxisPrice(val);
        ctx.fillText(lbl, pad.left + plotW + 5, py);
      }
    }

    // Opening baseline for visible window
    const baseVal = usePct ? 0 : winOpen;
    const basePy = yToPx(baseVal);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, basePy);
    ctx.lineTo(pad.left + plotW, basePy);
    ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.28)' : 'rgba(15, 23, 42, 0.24)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // Subtle volume ticks along bottom 14%
    let maxVVol = 0;
    for (let i = 0; i < n; i++) if (candles[i].v > maxVVol) maxVVol = candles[i].v;
    if (maxVVol > 0) {
      const vw = Math.max(1.8, (plotW / Math.max(1, n)) * 0.55);
      for (let i = 0; i < n; i++) {
        if (!candles[i].v) continue;
        const bh = (candles[i].v / maxVVol) * (plotH * 0.14);
        ctx.fillStyle = candles[i].c >= candles[i].o ? 'rgba(34, 197, 94, 0.24)' : 'rgba(251, 113, 133, 0.24)';
        ctx.fillRect(xToPx(i) - vw / 2, pad.top + plotH - bh, vw, bh);
      }
    }

    // Subtle vertical highlight column on hovered candle
    const hx = xToPx(activeLocal);
    if (localHover != null) {
      const colW = Math.max(4, plotW / Math.max(1, n));
      ctx.fillStyle = isDark ? 'rgba(56, 189, 248, 0.10)' : 'rgba(2, 132, 199, 0.08)';
      ctx.fillRect(hx - colW / 2, pad.top, colW, plotH);
    }

    if (gridState.chartStyle === 'candles') {
      drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, gridState.dataset.isLive, pad.top + plotH);
    } else {
      drawLineSeries(ctx, candles, xToPx, yToPx, pad.top, plotH, isUp);
    }

    // Crisp X-axis time ticks right along the bottom of every option chart!
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
    ctx.font = '500 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    [0, Math.floor((n - 1) * 0.5), n - 1].forEach((idx, k) => {
      ctx.textAlign = k === 0 ? 'left' : k === 2 ? 'right' : 'center';
      ctx.fillText(labelSlice[idx] || '', xToPx(idx), pad.top + plotH + 5);
    });

    // Synchronized Hover Crosshair + Floating OHLC HUD Pill inside chart!
    if (localHover != null) {
      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.moveTo(pad.left, hy);
      ctx.lineTo(pad.left + plotW, hy);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.45)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();

      const hud = `${labelSlice[activeLocal] || ''} · O ${activeRaw.o.toFixed(2)} H ${activeRaw.h.toFixed(2)} L ${activeRaw.l.toFixed(2)} C ${activeRaw.c.toFixed(2)}`;
      ctx.save();
      ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
      const tw = ctx.measureText(hud).width;
      ctx.beginPath();
      ctx.roundRect(pad.left + 4, pad.top + 2, tw + 12, 18, 4);
      ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.90)' : 'rgba(255, 255, 255, 0.94)';
      ctx.fill();
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.25)' : 'rgba(15, 23, 42, 0.15)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = isDark ? '#f8fafc' : '#0f172a';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(hud, pad.left + 10, pad.top + 11.5);
      ctx.restore();
    }

    const tagTxt = usePct ? `${ac.c >= 0 ? '+' : ''}${ac.c.toFixed(0)}%` : fmtAxisPrice(ac.c);
    drawRightPriceTag(ctx, pad.left + plotW, hy, tagTxt, isUp ? '#16a34a' : '#e11d48');
  }

  function renderLeverageComparison() {
    const wrap = $('gridLeverageBars');
    const ds = gridState.dataset;
    if (!wrap || !ds) return;

    const { start, end } = getVisibleSliceBounds();
    const idx =
      gridState.hoverIdx != null && gridState.hoverIdx >= start && gridState.hoverIdx < end
        ? gridState.hoverIdx
        : Math.max(0, end - 1);

    // Show the 9 strikes centered around ATM in the compact leverage widget (clicking any scrolls the full ladder to it!)
    const atmIdx = Math.max(0, ds.strikes.findIndex((s) => s.isAtm));
    const sStart = Math.max(0, atmIdx - 4);
    const sEnd = Math.min(ds.strikes.length, sStart + 9);
    const visibleRows = ds.strikes.slice(sStart, sEnd);

    let maxMag = 10;
    const computed = visibleRows.map((row) => {
      const cOpen = row.call ? Math.max(0.01, row.call.candles[start]?.o || 0.01) : 1;
      const pOpen = row.put ? Math.max(0.01, row.put.candles[start]?.o || 0.01) : 1;
      const cPct = row.call ? (((row.call.candles[idx]?.c || cOpen) - cOpen) / cOpen) * 100 : null;
      const pPct = row.put ? (((row.put.candles[idx]?.c || pOpen) - pOpen) / pOpen) * 100 : null;
      if (cPct != null) maxMag = Math.max(maxMag, Math.abs(cPct));
      if (pPct != null) maxMag = Math.max(maxMag, Math.abs(pPct));
      return { row, cPct, pPct };
    });

    let html = '';
    computed.forEach(({ row, cPct, pPct }) => {
      const cW = cPct != null ? Math.min(100, (Math.abs(cPct) / maxMag) * 100) : 0;
      const pW = pPct != null ? Math.min(100, (Math.abs(pPct) / maxMag) * 100) : 0;
      const cCls = cPct != null && cPct >= 0 ? 'pos-bar' : 'neg-bar';
      const pCls = pPct != null && pPct >= 0 ? 'pos-bar' : 'neg-bar';

      html += `
        <div class="lev-row clickable${row.isAtm ? ' atm' : ''}" data-jump-strike="${row.strike}" title="Click to scroll strike ladder to $${row.strike}">
          <div class="lev-side left">
            <span class="lev-num mono ${cPct != null && cPct >= 0 ? 'pos' : 'neg'}">${cPct != null ? (cPct >= 0 ? '+' : '') + cPct.toFixed(0) + '%' : '—'}</span>
            <div class="lev-track left"><div class="lev-fill ${cCls}" style="width:${cW.toFixed(1)}%"></div></div>
          </div>
          <div class="lev-strike mono">$${row.strike}</div>
          <div class="lev-side right">
            <div class="lev-track right"><div class="lev-fill ${pCls}" style="width:${pW.toFixed(1)}%"></div></div>
            <span class="lev-num mono ${pPct != null && pPct >= 0 ? 'pos' : 'neg'}">${pPct != null ? (pPct >= 0 ? '+' : '') + pPct.toFixed(0) + '%' : '—'}</span>
          </div>
        </div>
      `;
    });
    wrap.innerHTML = html;
  }

  function scheduleRedrawAll() {
    if (renderRaf) return;
    renderRaf = requestAnimationFrame(() => {
      renderRaf = null;
      renderCenterStockChart();
      renderTimeScrubber();
      miniCanvasRegistry.forEach(renderMiniChart);
      renderLeverageComparison();
    });
  }

  // -------------------------------------------------------------------------
  // INTERACTIVE DRAG-TO-PAN, WHEEL-TO-ZOOM & SYNCED HOVER ON EVERY CHART
  // -------------------------------------------------------------------------

  function attachChartInteractions(canvas, padLeft, padRight, allowPlainWheelZoom) {
    let dragging = false;
    let dragStartX = 0;
    let dragStartView = 0;

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      dragStartX = e.clientX;
      dragStartView = getVisibleSliceBounds().start;
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    });

    canvas.addEventListener('pointermove', (e) => {
      const ds = gridState.dataset;
      if (!ds || !ds.stockCandles.length) return;
      const rect = canvas.getBoundingClientRect();
      const pw = Math.max(10, rect.width - padLeft - padRight);
      const { start, count, total } = getVisibleSliceBounds();

      if (dragging) {
        const dx = e.clientX - dragStartX;
        const barsDelta = Math.round((-dx / pw) * count);
        const nextStart = clamp(dragStartView + barsDelta, 0, Math.max(0, total - count));
        if (nextStart !== gridState.viewStart) {
          gridState.viewStart = nextStart;
          updateZoomReadout();
          scheduleRedrawAll();
        }
        return;
      }

      const x = e.clientX - rect.left;
      const frac = clamp((x - padLeft) / pw, 0, 0.9999);
      const globalIdx = clamp(start + Math.floor(frac * count), 0, total - 1);
      if (globalIdx !== gridState.hoverIdx) {
        gridState.hoverIdx = globalIdx;
        scheduleRedrawAll();
      }
    });

    canvas.addEventListener('pointerup', () => {
      dragging = false;
      canvas.style.cursor = 'grab';
    });

    canvas.addEventListener('pointerleave', () => {
      dragging = false;
      canvas.style.cursor = 'grab';
      if (gridState.hoverIdx != null) {
        gridState.hoverIdx = null;
        scheduleRedrawAll();
      }
    });

    canvas.addEventListener('dblclick', () => {
      resetDefaultViewport('full');
    });

    canvas.addEventListener(
      'wheel',
      (e) => {
        // Center Stock Chart zooms on plain wheel; mini-charts let plain wheel scroll the strike ladder smoothly (zoom with Shift/Ctrl+wheel!)
        if (!allowPlainWheelZoom && !e.ctrlKey && !e.shiftKey) return;
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const pw = Math.max(10, rect.width - padLeft - padRight);
        const anchorFrac = clamp((e.clientX - rect.left - padLeft) / pw, 0.05, 0.95);
        zoomViewportAround(e.deltaY > 0 ? 1.22 : 0.82, anchorFrac);
      },
      { passive: false }
    );
  }

  function bindScrubberInteraction() {
    const canvas = $('gridScrubberCanvas');
    if (!canvas) return;
    let mode = null; // 'move' | 'left' | 'right'
    let downX = 0;
    let initStart = 0;
    let initEnd = 0;

    canvas.addEventListener('pointerdown', (e) => {
      const ds = gridState.dataset;
      if (!ds || !ds.stockCandles.length) return;
      const rect = canvas.getBoundingClientRect();
      const padX = 6;
      const pw = Math.max(10, rect.width - padX * 2);
      const x = e.clientX - rect.left;
      const { start, end, total } = getVisibleSliceBounds();
      const x0 = padX + (start / total) * pw;
      const x1 = padX + (end / total) * pw;

      downX = x;
      initStart = start;
      initEnd = end;

      if (Math.abs(x - x0) <= 10) mode = 'left';
      else if (Math.abs(x - x1) <= 10) mode = 'right';
      else if (x >= x0 && x <= x1) mode = 'move';
      else {
        // Click outside window -> jump window center there
        const clickIdx = Math.round(((x - padX) / pw) * total);
        const count = end - start;
        setViewport(clickIdx - Math.floor(count / 2), count);
        mode = 'move';
        initStart = getVisibleSliceBounds().start;
        initEnd = getVisibleSliceBounds().end;
      }
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!mode || !gridState.dataset) return;
      const rect = canvas.getBoundingClientRect();
      const padX = 6;
      const pw = Math.max(10, rect.width - padX * 2);
      const total = gridState.dataset.stockCandles.length;
      const dxBars = Math.round(((e.clientX - rect.left - downX) / pw) * total);
      const minC = Math.min(total, 18);

      if (mode === 'move') {
        const count = initEnd - initStart;
        setViewport(initStart + dxBars, count);
      } else if (mode === 'left') {
        const nextStart = clamp(initStart + dxBars, 0, initEnd - minC);
        setViewport(nextStart, initEnd - nextStart);
      } else if (mode === 'right') {
        const nextEnd = clamp(initEnd + dxBars, initStart + minC, total);
        setViewport(initStart, nextEnd - initStart);
      }
    });

    canvas.addEventListener('pointerup', () => {
      mode = null;
    });
  }

  // -------------------------------------------------------------------------
  // SYNCHRONIZED VERTICAL STRIKE LADDER SCROLLING
  // -------------------------------------------------------------------------

  function scrollStrikeLadderTo(strikeVal, smooth = true) {
    const callsScroll = $('gridCallsScroll');
    const putsScroll = $('gridPutsScroll');
    if (!callsScroll || !putsScroll) return;

    const targetCard = callsScroll.querySelector(`[data-strike-card="${strikeVal}"]`);
    if (!targetCard) return;

    const targetTop = Math.max(
      0,
      targetCard.offsetTop - callsScroll.clientHeight * 0.5 + targetCard.offsetHeight * 0.5
    );
    const opts = { top: targetTop, behavior: smooth ? 'smooth' : 'auto' };
    callsScroll.scrollTo(opts);
    putsScroll.scrollTo(opts);
  }

  function centerAtmStrike(smooth = true) {
    const ds = gridState.dataset;
    if (!ds) return;
    const atmRow = ds.strikes.find((r) => r.isAtm);
    if (atmRow) scrollStrikeLadderTo(atmRow.strike, smooth);
  }

  // -------------------------------------------------------------------------
  // BUILD DOM MINI-CHART CARDS
  // -------------------------------------------------------------------------

  function openStrikeInAnalyzer(series) {
    const ds = gridState.dataset;
    if (!ds || !series) return;
    const spot = ds.stockCandles[ds.stockCandles.length - 1].c;
    global.OptViz.App.loadLiveContract({
      symbol: ds.symbol,
      spot,
      strike: series.strike,
      dte: series.dte,
      iv: series.iv,
      right: series.right,
      side: 1,
      entryPrice: series.close,
      expiration: series.expiration || '',
      provider: ds.isLive ? ds.feedLabel : 'Strike Grid Simulator',
    });
    global.OptViz.App.setMainView('analyzer');
  }

  function buildGridDOM(preserveViewport = false) {
    const ds = gridState.dataset;
    if (!ds) return;

    const callsCol = $('gridCallsCol');
    const putsCol = $('gridPutsCol');
    callsCol.innerHTML = '';
    putsCol.innerHTML = '';
    miniCanvasRegistry = [];

    $('gridSourceBadge').textContent = ds.feedLabel;
    $('gridSourceBadge').className = 'badge ' + (ds.isLive ? 'live' : 'accent');
    if ($('gridStrikeCountTag')) {
      $('gridStrikeCountTag').textContent = `${ds.strikes.length} strikes · scroll`;
    }

    const expSel = $('gridExpSelect');
    if (ds.isLive && ds.expirations && ds.expirations.length > 0) {
      expSel.classList.remove('hidden');
      expSel.innerHTML = '';
      ds.expirations.forEach((exp) => {
        const o = document.createElement('option');
        o.value = exp;
        o.textContent = `Exp ${exp}`;
        if (exp === ds.expiration) o.selected = true;
        expSel.appendChild(o);
      });
    } else {
      expSel.classList.add('hidden');
    }

    $('gridSimBar').classList.toggle('hidden', ds.isLive);
    $('gridLiveModeWrap').classList.toggle('hidden', !ds.isLive);

    const lastSpot = ds.stockCandles[ds.stockCandles.length - 1].c;

    const makeCard = (series, isAtm, side, strikeNum) => {
      const card = document.createElement('div');
      card.className = 'mini-chart-card' + (isAtm ? ' atm-card' : '') + (side === 'call' ? ' side-call' : ' side-put');
      card.dataset.strikeCard = String(strikeNum);

      if (!series) {
        card.innerHTML = `<div class="mini-empty">No ${side.toUpperCase()} contract</div>`;
        return card;
      }

      const isItm = side === 'call' ? series.strike < lastSpot : series.strike > lastSpot;
      const mTag = isAtm ? 'ATM' : isItm ? 'ITM' : 'OTM';
      const mCls = isAtm ? '' : isItm ? 'itm' : 'otm';

      const hdr = document.createElement('div');
      hdr.className = 'mini-hdr';

      const left = document.createElement('div');
      left.className = 'mini-strike-group';
      left.innerHTML = `<strong class="mono">$${series.strike}${side === 'call' ? 'C' : 'P'}</strong><span class="pill-mini ${mCls}">${mTag}</span>`;

      const right = document.createElement('div');
      right.className = 'mini-val-group';
      const priceEl = document.createElement('span');
      priceEl.className = 'mini-price mono';
      const pctEl = document.createElement('span');
      pctEl.className = 'mini-pct mono';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'mini-open-btn';
      openBtn.textContent = '↗';
      openBtn.title = `Open $${series.strike} ${side.toUpperCase()} in Payoff, Greeks & 3D Analyzer`;
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openStrikeInAnalyzer(series);
      });

      right.append(priceEl, pctEl, openBtn);
      hdr.append(left, right);

      const cWrap = document.createElement('div');
      cWrap.className = 'mini-canvas-wrap';
      const canvas = document.createElement('canvas');
      cWrap.appendChild(canvas);
      attachChartInteractions(canvas, 6, 58, false);

      const foot = document.createElement('div');
      foot.className = 'mini-foot mono';

      card.append(hdr, cWrap, foot);

      miniCanvasRegistry.push({
        canvas,
        series,
        headerPriceEl: priceEl,
        headerPctEl: pctEl,
        footerEl: foot,
      });

      return card;
    };

    ds.strikes.forEach((row) => {
      callsCol.appendChild(makeCard(row.call, row.isAtm, 'call', row.strike));
      putsCol.appendChild(makeCard(row.put, row.isAtm, 'put', row.strike));
    });

    if (!preserveViewport) {
      resetDefaultViewport('auto');
      requestAnimationFrame(() => centerAtmStrike(false));
    } else {
      updateZoomReadout();
      scheduleRedrawAll();
    }
  }

  // -------------------------------------------------------------------------
  // PUBLIC LOADING & EVENTS
  // -------------------------------------------------------------------------

  function refreshFromCurrentSource(preserveViewport = false) {
    if (gridState.sourceMode === 'live' && gridState.livePayload) {
      gridState.dataset = buildLiveDataset(gridState.livePayload);
    } else {
      gridState.dataset = buildSimulatedDataset();
    }
    buildGridDOM(preserveViewport);
  }

  async function loadLiveSymbol(symbol, expiration = null, quiet = false) {
    const sym = (symbol || '').trim().toUpperCase();
    if (!sym || gridState.loading) return;

    gridState.loading = true;
    const badge = $('gridSourceBadge');
    if (badge && !quiet) badge.textContent = `Loading ${sym} (${tfLabelHuman(gridState.timeframe)})...`;

    const isIntraday = gridState.timeframe === '1M_LIVE' || gridState.timeframe === '1D' || gridState.timeframe === '15M';
    const reqDate = isIntraday ? gridState.sessionDate : null;

    try {
      const payload = await global.OptViz.Market.fetchHistory(
        sym,
        gridState.timeframe,
        expiration,
        gridState.strikeCount,
        reqDate
      );
      gridState.sourceMode = 'live';
      gridState.livePayload = payload;
      gridState.hoverIdx = null;
      if (payload.sessionDate && isIntraday) {
        gridState.sessionDate = payload.sessionDate;
        syncDateControlsUI();
      }
      gridState.dataset = buildLiveDataset(payload);
      buildGridDOM(quiet);
    } catch (err) {
      gridState.sourceMode = 'sim';
      gridState.dataset = buildSimulatedDataset();
      buildGridDOM(false);
      const statusEl = $('marketStatusMsg');
      if (statusEl) {
        statusEl.textContent = `Strike Grid (${reqDate || gridState.timeframe}): ${err.message}`;
        statusEl.className = 'market-status-msg error';
      }
    } finally {
      gridState.loading = false;
    }
  }

  async function refreshLiveQuiet() {
    if (gridState.sessionDate && gridState.sessionDate < todayIso()) return;
    const sym =
      (gridState.livePayload && gridState.livePayload.symbol) ||
      (global.OptViz.Market && global.OptViz.Market.getSymbol());
    if (!sym || gridState.loading) return;
    const exp = gridState.livePayload ? gridState.livePayload.selectedExpiration : null;
    return loadLiveSymbol(sym, exp, true);
  }

  function syncDateControlsUI() {
    const today = todayIso();
    const isIntraday =
      gridState.timeframe === '1M_LIVE' || gridState.timeframe === '1D' || gridState.timeframe === '15M';
    const isToday = gridState.sessionDate >= today;

    if ($('gridDateControls')) {
      $('gridDateControls').classList.toggle('hidden', !isIntraday);
    }
    if ($('gridDateInput')) {
      $('gridDateInput').max = today;
      $('gridDateInput').value = gridState.sessionDate;
    }
    if ($('btnGridToday')) {
      $('btnGridToday').classList.toggle('active', isToday);
    }
    if ($('btnGridNextDay')) {
      $('btnGridNextDay').disabled = isToday;
    }
    if ($('gridWindowSelect')) {
      $('gridWindowSelect').classList.toggle('hidden', gridState.timeframe !== '1M_LIVE');
    }
  }

  function applySessionDateChange(newIso) {
    const today = todayIso();
    const clamped = !newIso || newIso > today ? today : newIso;
    gridState.sessionDate = clamped;
    syncDateControlsUI();

    if (gridState.sourceMode === 'live' && gridState.livePayload) {
      loadLiveSymbol(gridState.livePayload.symbol, gridState.livePayload.selectedExpiration);
    } else if (global.OptViz.Market && global.OptViz.Market.getSymbol()) {
      loadLiveSymbol(global.OptViz.Market.getSymbol());
    } else {
      gridState.seed = Math.abs(clamped.split('-').reduce((a, b) => a * 31 + parseInt(b, 10), 7));
      refreshFromCurrentSource(false);
    }
  }

  function onViewActivated() {
    gridState.active = true;
    const marketSym = global.OptViz.Market && global.OptViz.Market.getSymbol();
    if (marketSym && (!gridState.livePayload || gridState.livePayload.symbol !== marketSym)) {
      loadLiveSymbol(marketSym);
    } else if (!gridState.dataset) {
      refreshFromCurrentSource(false);
    } else {
      scheduleRedrawAll();
    }
  }

  function onViewDeactivated() {
    gridState.active = false;
  }

  function bindGridEvents() {
    const stockCanvas = $('gridStockCanvas');
    if (stockCanvas) {
      attachChartInteractions(stockCanvas, 10, 62, true);
    }
    bindScrubberInteraction();

    // Synced vertical scrolling between Left Calls ladder & Right Puts ladder
    const callsScroll = $('gridCallsScroll');
    const putsScroll = $('gridPutsScroll');
    if (callsScroll && putsScroll) {
      callsScroll.addEventListener('scroll', () => {
        if (syncingScroll) return;
        syncingScroll = true;
        putsScroll.scrollTop = callsScroll.scrollTop;
        requestAnimationFrame(() => {
          syncingScroll = false;
        });
      });
      putsScroll.addEventListener('scroll', () => {
        if (syncingScroll) return;
        syncingScroll = true;
        callsScroll.scrollTop = putsScroll.scrollTop;
        requestAnimationFrame(() => {
          syncingScroll = false;
        });
      });
    }

    // Clicking any strike row in Strike Leverage jumps both ladders straight to that strike!
    if ($('gridLeverageBars')) {
      $('gridLeverageBars').addEventListener('click', (e) => {
        const row = e.target.closest('[data-jump-strike]');
        if (row) scrollStrikeLadderTo(row.dataset.jumpStrike, true);
      });
    }

    if ($('btnGridCenterAtm')) {
      $('btnGridCenterAtm').addEventListener('click', () => centerAtmStrike(true));
    }

    // Zoom toolbar buttons
    if ($('btnGridZoomIn')) {
      $('btnGridZoomIn').addEventListener('click', () => zoomViewportAround(0.7, 0.5));
    }
    if ($('btnGridZoomOut')) {
      $('btnGridZoomOut').addEventListener('click', () => zoomViewportAround(1.4, 0.5));
    }
    if ($('btnGridZoomFit')) {
      $('btnGridZoomFit').addEventListener('click', () => resetDefaultViewport('full'));
    }

    document.querySelectorAll('[data-grid-tf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        gridState.timeframe = btn.dataset.gridTf;
        document.querySelectorAll('[data-grid-tf]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        syncDateControlsUI();
        if (gridState.sourceMode === 'live' && gridState.livePayload) {
          loadLiveSymbol(gridState.livePayload.symbol, gridState.livePayload.selectedExpiration);
        } else {
          refreshFromCurrentSource(false);
        }
      });
    });

    if ($('btnGridPrevDay')) {
      $('btnGridPrevDay').addEventListener('click', () => {
        applySessionDateChange(shiftTradingDay(gridState.sessionDate, -1));
      });
    }
    if ($('btnGridNextDay')) {
      $('btnGridNextDay').addEventListener('click', () => {
        applySessionDateChange(shiftTradingDay(gridState.sessionDate, 1));
      });
    }
    if ($('btnGridToday')) {
      $('btnGridToday').addEventListener('click', () => {
        applySessionDateChange(todayIso());
      });
    }
    if ($('gridDateInput')) {
      $('gridDateInput').addEventListener('change', (e) => {
        if (e.target.value) applySessionDateChange(e.target.value);
      });
    }
    if ($('gridWindowSelect')) {
      $('gridWindowSelect').addEventListener('change', (e) => {
        resetDefaultViewport(e.target.value);
      });
    }
    syncDateControlsUI();

    $('btnGridStyleCandles').addEventListener('click', () => {
      gridState.chartStyle = 'candles';
      $('btnGridStyleCandles').classList.add('active');
      $('btnGridStyleLine').classList.remove('active');
      scheduleRedrawAll();
    });
    $('btnGridStyleLine').addEventListener('click', () => {
      gridState.chartStyle = 'line';
      $('btnGridStyleLine').classList.add('active');
      $('btnGridStyleCandles').classList.remove('active');
      scheduleRedrawAll();
    });

    if ($('btnGridSizeNormal') && $('btnGridSizeTall')) {
      $('btnGridSizeNormal').addEventListener('click', () => {
        gridState.chartSize = 'normal';
        $('btnGridSizeNormal').classList.add('active');
        $('btnGridSizeTall').classList.remove('active');
        $('strikeGridView').classList.remove('tall-charts');
        requestAnimationFrame(() => {
          scheduleRedrawAll();
          centerAtmStrike(false);
        });
      });
      $('btnGridSizeTall').addEventListener('click', () => {
        gridState.chartSize = 'tall';
        $('btnGridSizeTall').classList.add('active');
        $('btnGridSizeNormal').classList.remove('active');
        $('strikeGridView').classList.add('tall-charts');
        requestAnimationFrame(() => {
          scheduleRedrawAll();
          centerAtmStrike(false);
        });
      });
    }

    $('btnGridScalePrice').addEventListener('click', () => {
      gridState.scaleMode = 'price';
      $('btnGridScalePrice').classList.add('active');
      $('btnGridScalePct').classList.remove('active');
      scheduleRedrawAll();
    });
    $('btnGridScalePct').addEventListener('click', () => {
      gridState.scaleMode = 'pct';
      $('btnGridScalePct').classList.add('active');
      $('btnGridScalePrice').classList.remove('active');
      scheduleRedrawAll();
    });

    $('btnGridOptHybrid').addEventListener('click', () => {
      gridState.optPricingMode = 'hybrid';
      $('btnGridOptHybrid').classList.add('active');
      $('btnGridOptBs').classList.remove('active');
      refreshFromCurrentSource(true);
    });
    $('btnGridOptBs').addEventListener('click', () => {
      gridState.optPricingMode = 'bs';
      $('btnGridOptBs').classList.add('active');
      $('btnGridOptHybrid').classList.remove('active');
      refreshFromCurrentSource(true);
    });

    $('gridExpSelect').addEventListener('change', (e) => {
      if (gridState.livePayload) {
        loadLiveSymbol(gridState.livePayload.symbol, e.target.value);
      }
    });

    document.querySelectorAll('[data-sim-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.simPreset;
        gridState.sourceMode = 'sim';
        gridState.simPreset = preset;
        if (preset === 'random') gridState.seed += 17;
        document.querySelectorAll('[data-sim-preset]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        refreshFromCurrentSource(false);
      });
    });

    $('btnGridUseSim').addEventListener('click', () => {
      gridState.sourceMode = 'sim';
      refreshFromCurrentSource(false);
    });

    window.addEventListener('resize', () => {
      if (gridState.active && gridState.dataset) {
        scheduleRedrawAll();
      }
    });
  }

  function init() {
    bindGridEvents();
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.StrikeGrid = {
    init,
    onViewActivated,
    onViewDeactivated,
    loadLiveSymbol,
    refreshLiveQuiet,
    refresh: () => {
      if (gridState.active) refreshFromCurrentSource(true);
    },
    isActive: () => gridState.active,
  };
})(window);
