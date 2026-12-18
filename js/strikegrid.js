/**
 * OptViz Multi-Strike Options Performance Grid ("Strike Grid View")
 * 3-Column Synchronized Layout:
 *   - Left:   Separate OHLC Candlestick / Line mini-charts for each Call strike (High -> Low)
 *   - Center: Underlying Stock OHLC Candlestick / Line chart on exact same timeframe + Strike Leverage Bars
 *   - Right:  Separate OHLC Candlestick / Line mini-charts for each Put strike (High -> Low)
 *
 * Features:
 *  - Granular intraday timeframes: 1m (45m zoomed), 1m (1D session), 5m, 15m, 5D, 1M
 *  - Candlesticks | Line toggle with real Alpaca SIP + bulk OPRA OHLCV bars
 *  - Right-hand Y-axis price ticks + live price pill on every mini-chart
 *  - Real OPRA printed candles rendered solid; BS-estimated gap-fill candles rendered translucent/hollow
 *  - Synchronized crosshair + live O/H/L/C readout across all charts simultaneously
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const gridState = {
    active: false,
    sourceMode: 'sim', // 'live' | 'sim'
    timeframe: '1M_30', // '1M_30' | '1M_LIVE' | '1D' | '15M' | '5D' | '1M'
    strikeCount: 7, // 5 | 7 | 9
    chartStyle: 'candles', // 'candles' | 'line'
    scaleMode: 'price', // 'price' | 'pct'
    optPricingMode: 'hybrid', // 'hybrid' | 'bs'
    simPreset: 'rally',
    seed: 42,
    hoverIdx: null,
    loading: false,
    livePayload: null,
    dataset: null,
  };

  let miniCanvasRegistry = [];
  let renderRaf = null;

  // -------------------------------------------------------------------------
  // HELPERS
  // -------------------------------------------------------------------------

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
    if (spot < 600) return 10;
    return 15;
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
    if (Math.abs(v) >= 10) return '$' + v.toFixed(2);
    return '$' + v.toFixed(2);
  }

  function tfLabelHuman(tf) {
    const map = {
      '1M_30': '1m (Last 45m)',
      '1M_LIVE': '1m (Today)',
      '1D': '5m (1D)',
      '15M': '15m (2D)',
      '5D': '30m (5D)',
      '1M': '1h (1M)',
    };
    return map[tf] || tf;
  }

  // -------------------------------------------------------------------------
  // SIMULATED OHLC DATASET (works offline / without API keys)
  // -------------------------------------------------------------------------

  function buildSimulatedDataset() {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();

    const tfMeta = {
      '1M_30': { spanDays: 45 / 1440, stepMin: 1, nPts: 45 },
      '1M_LIVE': { spanDays: 90 / 1440, stepMin: 1, nPts: 75 },
      '1D': { spanDays: 1, stepMin: 5, nPts: 60 },
      '15M': { spanDays: 2, stepMin: 15, nPts: 56 },
      '5D': { spanDays: 5, stepMin: 30, nPts: 60 },
      '1M': { spanDays: 22, stepMin: 60, nPts: 60 },
    };
    const meta = tfMeta[gridState.timeframe] || tfMeta['1M_30'];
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

    const tfVol = (baseIvPct / 100) * Math.sqrt(Math.max(spanDays, 0.2) / 252);
    const moveScale = Math.max(0.014, Math.min(0.22, tfVol * 1.45));

    const closesRaw = new Float64Array(nPts);
    let cur = 0;
    const gapIdx = Math.floor(nPts * 0.58);

    for (let i = 0; i < nPts; i++) {
      const u = i / Math.max(1, nPts - 1);
      const noise = gauss(rng) * (moveScale * 0.16);

      if (gridState.simPreset === 'rally') {
        cur += (moveScale * 1.15) / nPts + noise * 0.8 + Math.sin(u * Math.PI * 3.5) * (moveScale * 0.015);
      } else if (gridState.simPreset === 'selloff') {
        cur += (-moveScale * 1.15) / nPts + noise * 0.85;
      } else if (gridState.simPreset === 'v_reversal') {
        const slope = u < 0.48 ? -moveScale * 2.2 : moveScale * 2.7;
        cur += slope / nPts + noise * 0.7;
      } else if (gridState.simPreset === 'choppy') {
        cur = Math.sin(u * Math.PI * 5) * (moveScale * 0.25) + noise * 1.4;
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
      const op = i === 0 ? cl * (1 - gauss(rng) * 0.0012) : prevClose;
      const bodyHi = Math.max(op, cl);
      const bodyLo = Math.min(op, cl);
      const wickMag = Math.abs(cl - op) * (0.4 + rng() * 0.9) + cl * (moveScale * 0.045) * rng();
      const hi = bodyHi + wickMag * (0.4 + rng() * 0.7);
      const lo = Math.max(0.5, bodyLo - wickMag * (0.4 + rng() * 0.7));
      const vSpike = gridState.simPreset === 'earnings_gap' && i === gapIdx ? 3.5 : 1;
      const vol = Math.round((40 + rng() * 80) * vSpike);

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
          const ph = Math.max(po, pc, pHiS, pLoS);
          const pl = Math.min(po, pc, pHiS, pLoS);

          candles[i] = { o: po, h: ph, l: pl, c: pc, v: sc.v, isReal: true };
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
          changePct: pctCandles[nPts - 1].c,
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
  // LIVE ALPACA SIP + BULK OPRA OHLC DATASET
  // -------------------------------------------------------------------------

  function buildLiveDataset(payload) {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();
    const r = (appState.r || 4.5) / 100;
    const q = (appState.q || 0) / 100;

    const sBars = payload.stockBars || [];
    if (!sBars.length) return buildSimulatedDataset();

    const times = sBars.map((b) => b.t);
    const labels = sBars.map((b) => fmtTimeLabel(b.t, payload.timeframe));
    const stockCandles = sBars.map((b) => {
      const o = Number(b.o != null ? b.o : b.c);
      const c = Number(b.c);
      const h = Math.max(o, c, Number(b.h != null ? b.h : c));
      const l = Math.min(o, c, Number(b.l != null ? b.l : c));
      return { o, h, l, c, v: Number(b.v || 0) };
    });

    // Append/update live SIP mid-candle tick if spot differs from latest closed bar
    const lastBar = stockCandles[stockCandles.length - 1];
    const hasLiveTick = payload.spot > 0 && Math.abs(payload.spot - lastBar.c) > 0.005;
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
    const expEpoch = expDate ? new Date(expDate + 'T21:00:00Z').getTime() : stockEpochs[nPts - 1] + 14 * 86400000;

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
          realMap.set(new Date(ob.t).getTime(), { o: oo, h: oh, l: ol, c: oc, v: Number(ob.v || 0) });
        });

        const ivPct = cObj.iv && cObj.iv > 1 ? cObj.iv : Math.max(15, appState.iv || 32);
        const sigma = ivPct / 100;

        const bsAt = (S, barDte) =>
          Math.max(
            0.01,
            Number(
              M.priceLeg({ type: right, S, K: row.strike, T: barDte / 365, sigma, r, q }).price.toFixed(2)
            )
          );

        const candles = new Array(nPts);
        const pctCandles = new Array(nPts);
        let realCount = 0;

        for (let i = 0; i < nPts; i++) {
          const ep = stockEpochs[i];
          const sc = stockCandles[i];
          const barDte = Math.max(0.02, (expEpoch - ep) / (1000 * 60 * 60 * 24));

          if (gridState.optPricingMode === 'hybrid' && realMap.has(ep)) {
            const rb = realMap.get(ep);
            candles[i] = { ...rb, isReal: true };
            realCount++;
          } else {
            const po = bsAt(sc.o, barDte);
            const pc = bsAt(sc.c, barDte);
            const pH = bsAt(sc.h, barDte);
            const pL = bsAt(sc.l, barDte);
            candles[i] = {
              o: po,
              h: Math.max(po, pc, pH, pL),
              l: Math.min(po, pc, pH, pL),
              c: pc,
              v: 0,
              isReal: false,
            };
          }
        }

        // Anchor latest tick to live OPRA mid when available
        if (gridState.optPricingMode === 'hybrid' && cObj.mid > 0) {
          const last = candles[nPts - 1];
          const prevC = nPts > 1 ? candles[nPts - 2].c : cObj.mid;
          const midPx = Number(cObj.mid.toFixed(2));
          if (!last.isReal) {
            candles[nPts - 1] = {
              o: prevC,
              h: Math.max(prevC, midPx),
              l: Math.min(prevC, midPx),
              c: midPx,
              v: last.v,
              isReal: true,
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
          realCount,
          open: candles[0].o,
          close: candles[nPts - 1].c,
          changePct: pctCandles[nPts - 1].c,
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

    return {
      symbol: payload.symbol,
      isLive: true,
      feedLabel: `Alpaca ${(payload.feed || 'sip').toUpperCase()} · ${(payload.optionsFeed || 'opra').toUpperCase()} (${payload.barTimeframe})`,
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
  // SHARED CANDLESTICK & LINE DRAWING PRIMITIVES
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

  function drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, distinguishReal) {
    const n = candles.length;
    const stepPx = plotW / Math.max(1, n);
    const bodyW = Math.max(2, Math.min(11, stepPx * 0.68));

    for (let i = 0; i < n; i++) {
      const c = candles[i];
      const cx = xToPx(i);
      const yO = yToPx(c.o);
      const yC = yToPx(c.c);
      const yH = yToPx(c.h);
      const yL = yToPx(c.l);
      const bull = c.c >= c.o;
      const isEstimated = distinguishReal && c.isReal === false;

      const col = bull ? '#10b981' : '#f43f5e';
      const estAlpha = isDark ? 0.36 : 0.42;

      ctx.save();
      if (isEstimated) ctx.globalAlpha = estAlpha;

      // Wick
      ctx.beginPath();
      ctx.moveTo(cx, yH);
      ctx.lineTo(cx, yL);
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, Math.min(1.6, bodyW * 0.22));
      ctx.stroke();

      // Body
      const top = Math.min(yO, yC);
      const bh = Math.max(1.4, Math.abs(yC - yO));
      if (isEstimated) {
        ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.85)';
        ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - bodyW / 2, top, bodyW, bh);
      } else {
        ctx.fillStyle = col;
        ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);
      }
      ctx.restore();
    }
  }

  function drawLineSeries(ctx, candles, xToPx, yToPx, padTop, plotH, isUp) {
    const n = candles.length;
    const lineCol = isUp ? '#10b981' : '#f43f5e';
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, isUp ? 'rgba(16, 185, 129, 0.24)' : 'rgba(244, 63, 94, 0.24)');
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
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  function drawRightPriceTag(ctx, xRight, py, text, bgColor) {
    ctx.save();
    ctx.font = '700 9.5px "JetBrains Mono", ui-monospace, monospace';
    const tw = ctx.measureText(text).width;
    const bw = Math.max(44, tw + 8);
    const bh = 15;
    ctx.beginPath();
    ctx.roundRect(xRight + 2, py - bh / 2, bw, bh, 3);
    ctx.fillStyle = bgColor;
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, xRight + 6, py + 0.5);
    ctx.restore();
  }

  // -------------------------------------------------------------------------
  // CENTER UNDERLYING STOCK CHART
  // -------------------------------------------------------------------------

  function renderCenterStockChart() {
    const canvas = $('gridStockCanvas');
    const ds = gridState.dataset;
    if (!canvas || !ds || !ds.stockCandles.length) return;

    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';

    const candles = ds.stockCandles;
    const n = candles.length;
    const pOpen = candles[0].o;
    const pLast = candles[n - 1].c;
    const isUp = pLast >= pOpen;

    const pad = { top: 20, right: 62, bottom: 26, left: 10 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    // Compute clean Y bounds from stock highs/lows (include nearby ATM strikes softly without squashing 1m candles!)
    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < n; i++) {
      if (candles[i].l < minP) minP = candles[i].l;
      if (candles[i].h > maxP) maxP = candles[i].h;
    }
    const priceSpan = Math.max(0.25, maxP - minP);
    // On 5D/1M zoom out slightly to show strike lines; on 1m zoomed view keep candles tall & clear!
    if (gridState.timeframe === '5D' || gridState.timeframe === '1M') {
      const sVals = ds.strikes.map((s) => s.strike);
      minP = Math.min(minP, Math.min(...sVals));
      maxP = Math.max(maxP, Math.max(...sVals));
    }
    const span = Math.max(priceSpan, maxP - minP, 0.25);
    minP -= span * 0.1;
    maxP += span * 0.1;

    const xToPx = (idx) => pad.left + ((idx + 0.5) / Math.max(1, n)) * plotW;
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

      ctx.fillStyle = isDark ? '#64748b' : '#64748b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('$' + val.toFixed(2), pad.left + plotW + 6, py);
    }

    // Strike reference lines that fall within the visible price range
    ds.strikes.forEach((row) => {
      if (row.strike < minP || row.strike > maxP) return;
      const py = yToPx(row.strike);
      ctx.save();
      ctx.setLineDash(row.isAtm ? [4, 3] : [2, 4]);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = row.isAtm ? 'rgba(56, 189, 248, 0.65)' : 'rgba(245, 158, 11, 0.32)';
      ctx.lineWidth = row.isAtm ? 1.25 : 1;
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = row.isAtm ? '#38bdf8' : '#f59e0b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('K$' + row.strike, pad.left + 4, py - 7);
    });

    // Subtle volume histogram along bottom 16%
    let maxV = 1;
    for (let i = 0; i < n; i++) if (candles[i].v > maxV) maxV = candles[i].v;
    const barW = Math.max(1.5, (plotW / Math.max(1, n)) * 0.62);
    for (let i = 0; i < n; i++) {
      const bh = (candles[i].v / maxV) * (plotH * 0.16);
      const bull = candles[i].c >= candles[i].o;
      ctx.fillStyle = bull ? 'rgba(16, 185, 129, 0.18)' : 'rgba(244, 63, 94, 0.18)';
      ctx.fillRect(xToPx(i) - barW / 2, pad.top + plotH - bh, barW, bh);
    }

    // Draw Candlesticks OR Line
    if (gridState.chartStyle === 'candles') {
      drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, false);
    } else {
      drawLineSeries(ctx, candles, xToPx, yToPx, pad.top, plotH, isUp);
    }

    // X-axis timestamp ticks (start, mid, end)
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    [0, Math.floor((n - 1) * 0.5), n - 1].forEach((idx, k) => {
      ctx.textAlign = k === 0 ? 'left' : k === 2 ? 'right' : 'center';
      ctx.fillText(ds.labels[idx] || '', xToPx(idx), pad.top + plotH + 7);
    });

    // Synchronized Hover Crosshair & Right-Axis Live Price Pill
    const activeIdx = gridState.hoverIdx != null ? Math.min(n - 1, gridState.hoverIdx) : n - 1;
    const ac = candles[activeIdx];
    const hx = xToPx(activeIdx);
    const hy = yToPx(ac.c);

    if (gridState.hoverIdx != null) {
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.moveTo(pad.left, hy);
      ctx.lineTo(pad.left + plotW, hy);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.42)' : 'rgba(15, 23, 42, 0.32)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    drawRightPriceTag(ctx, pad.left + plotW, hy, '$' + ac.c.toFixed(2), ac.c >= ac.o ? '#059669' : '#e11d48');

    // Update Center Stock Header & OHLC Strip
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
      gridState.hoverIdx != null
        ? `${ds.labels[activeIdx]} · ${ohlcStr}`
        : `${tfLabelHuman(gridState.timeframe)} · ${ohlcStr}`;
  }

  // -------------------------------------------------------------------------
  // MINI CALL / PUT CANDLESTICK CHARTS (with right-side Y-axis price scale!)
  // -------------------------------------------------------------------------

  function renderMiniChart(entry) {
    const { canvas, series, headerPriceEl, headerPctEl, footerEl } = entry;
    if (!canvas || !series) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';
    const usePct = gridState.scaleMode === 'pct';

    const candles = usePct ? series.pctCandles : series.candles;
    const n = candles.length;
    const activeIdx = gridState.hoverIdx != null ? Math.min(n - 1, gridState.hoverIdx) : n - 1;
    const activeRaw = series.candles[activeIdx];
    const activePct = series.pctCandles[activeIdx].c;
    const isUp = activePct >= 0;

    headerPriceEl.textContent = '$' + activeRaw.c.toFixed(2);
    headerPctEl.textContent = `${activePct >= 0 ? '+' : ''}${activePct.toFixed(1)}%`;
    headerPctEl.className = 'mini-pct mono ' + (isUp ? 'pos' : 'neg');

    if (footerEl) {
      if (gridState.hoverIdx != null) {
        footerEl.textContent = `O $${activeRaw.o.toFixed(2)} · H $${activeRaw.h.toFixed(2)} · L $${activeRaw.l.toFixed(2)} · C $${activeRaw.c.toFixed(2)}`;
      } else {
        const hiAll = Math.max(...series.candles.map((x) => x.h));
        const loAll = Math.min(...series.candles.map((x) => x.l));
        const printStr = gridState.dataset.isLive && series.realCount > 0 ? ` · ${series.realCount}p` : '';
        footerEl.textContent = `Δ ${(series.delta >= 0 ? '+' : '') + series.delta.toFixed(2)} · IV ${series.iv.toFixed(0)}% · Rng $${loAll.toFixed(2)}–$${hiAll.toFixed(2)}${printStr}`;
      }
    }

    const pad = { top: 8, right: 50, bottom: 8, left: 6 };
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
    minV -= span * 0.1;
    maxV += span * 0.12;

    const xToPx = (i) => pad.left + ((i + 0.5) / Math.max(1, n)) * plotW;
    const yToPx = (v) => pad.top + (1 - (v - minV) / (maxV - minV)) * plotH;

    // 3 horizontal price guide lines + right-axis price ticks (High / Mid / Low)
    ctx.font = '500 9.5px "JetBrains Mono", ui-monospace, monospace';
    [maxV - span * 0.08, 0.5 * (minV + maxV), minV + span * 0.08].forEach((val) => {
      const py = yToPx(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.09)' : 'rgba(15, 23, 42, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = isDark ? '#64748b' : '#64748b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const lbl = usePct ? `${val >= 0 ? '+' : ''}${val.toFixed(0)}%` : fmtAxisPrice(val);
      ctx.fillText(lbl, pad.left + plotW + 5, py);
    });

    // Opening baseline
    const baseVal = usePct ? 0 : series.candles[0].o;
    const basePy = yToPx(baseVal);
    ctx.save();
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, basePy);
    ctx.lineTo(pad.left + plotW, basePy);
    ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.24)' : 'rgba(15, 23, 42, 0.20)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // Subtle option volume ticks along bottom 16%
    let maxVVol = 0;
    for (let i = 0; i < n; i++) if (candles[i].v > maxVVol) maxVVol = candles[i].v;
    if (maxVVol > 0) {
      const vw = Math.max(1.5, (plotW / Math.max(1, n)) * 0.55);
      for (let i = 0; i < n; i++) {
        if (!candles[i].v) continue;
        const bh = (candles[i].v / maxVVol) * (plotH * 0.16);
        ctx.fillStyle = candles[i].c >= candles[i].o ? 'rgba(16, 185, 129, 0.22)' : 'rgba(244, 63, 94, 0.22)';
        ctx.fillRect(xToPx(i) - vw / 2, pad.top + plotH - bh, vw, bh);
      }
    }

    // Draw Candlesticks OR Line
    if (gridState.chartStyle === 'candles') {
      drawCandles(ctx, candles, xToPx, yToPx, plotW, isDark, gridState.dataset.isLive);
    } else {
      drawLineSeries(ctx, candles, xToPx, yToPx, pad.top, plotH, isUp);
    }

    // Synchronized Hover Crosshair & Right-Axis Live Price Tag
    const ac = candles[activeIdx];
    const hx = xToPx(activeIdx);
    const hy = yToPx(ac.c);

    if (gridState.hoverIdx != null) {
      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.moveTo(pad.left, hy);
      ctx.lineTo(pad.left + plotW, hy);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.42)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    const tagTxt = usePct ? `${ac.c >= 0 ? '+' : ''}${ac.c.toFixed(0)}%` : fmtAxisPrice(ac.c);
    drawRightPriceTag(ctx, pad.left + plotW, hy, tagTxt, isUp ? '#059669' : '#e11d48');
  }

  function renderLeverageComparison() {
    const wrap = $('gridLeverageBars');
    const ds = gridState.dataset;
    if (!wrap || !ds) return;

    const idx = gridState.hoverIdx != null ? gridState.hoverIdx : ds.stockCandles.length - 1;
    let maxMag = 10;
    ds.strikes.forEach((row) => {
      if (row.call) maxMag = Math.max(maxMag, Math.abs(row.call.pctCandles[idx]?.c || 0));
      if (row.put) maxMag = Math.max(maxMag, Math.abs(row.put.pctCandles[idx]?.c || 0));
    });

    let html = '';
    ds.strikes.forEach((row) => {
      const cPct = row.call ? row.call.pctCandles[idx]?.c : null;
      const pPct = row.put ? row.put.pctCandles[idx]?.c : null;
      const cW = cPct != null ? Math.min(100, (Math.abs(cPct) / maxMag) * 100) : 0;
      const pW = pPct != null ? Math.min(100, (Math.abs(pPct) / maxMag) * 100) : 0;
      const cCls = cPct != null && cPct >= 0 ? 'pos-bar' : 'neg-bar';
      const pCls = pPct != null && pPct >= 0 ? 'pos-bar' : 'neg-bar';

      html += `
        <div class="lev-row${row.isAtm ? ' atm' : ''}">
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
      miniCanvasRegistry.forEach(renderMiniChart);
      renderLeverageComparison();
    });
  }

  function attachSyncHover(canvas, padLeft, padRight) {
    canvas.addEventListener('pointermove', (e) => {
      const ds = gridState.dataset;
      if (!ds || !ds.stockCandles.length) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const pw = Math.max(10, rect.width - padLeft - padRight);
      const frac = Math.min(1, Math.max(0, (x - padLeft) / pw));
      const idx = Math.min(
        ds.stockCandles.length - 1,
        Math.max(0, Math.floor(frac * ds.stockCandles.length))
      );
      if (idx !== gridState.hoverIdx) {
        gridState.hoverIdx = idx;
        scheduleRedrawAll();
      }
    });
    canvas.addEventListener('pointerleave', () => {
      if (gridState.hoverIdx != null) {
        gridState.hoverIdx = null;
        scheduleRedrawAll();
      }
    });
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

  function buildGridDOM() {
    const ds = gridState.dataset;
    if (!ds) return;

    const callsCol = $('gridCallsCol');
    const putsCol = $('gridPutsCol');
    callsCol.innerHTML = '';
    putsCol.innerHTML = '';
    miniCanvasRegistry = [];

    $('gridSourceBadge').textContent = ds.feedLabel;
    $('gridSourceBadge').className = 'badge ' + (ds.isLive ? 'live' : 'accent');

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

    const makeCard = (series, isAtm, side) => {
      const card = document.createElement('div');
      card.className = 'mini-chart-card' + (isAtm ? ' atm-card' : '') + (side === 'call' ? ' side-call' : ' side-put');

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
      right.append(priceEl, pctEl);

      hdr.append(left, right);

      const cWrap = document.createElement('div');
      cWrap.className = 'mini-canvas-wrap';
      const canvas = document.createElement('canvas');
      cWrap.appendChild(canvas);
      attachSyncHover(canvas, 6, 50);

      const foot = document.createElement('div');
      foot.className = 'mini-foot mono';

      card.append(hdr, cWrap, foot);
      card.title = `Click to open $${series.strike} ${side.toUpperCase()} in Payoff, Greeks & 3D Surface Analyzer`;
      card.addEventListener('click', () => openStrikeInAnalyzer(series));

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
      callsCol.appendChild(makeCard(row.call, row.isAtm, 'call'));
      putsCol.appendChild(makeCard(row.put, row.isAtm, 'put'));
    });

    scheduleRedrawAll();
  }

  // -------------------------------------------------------------------------
  // PUBLIC LOADING & EVENTS
  // -------------------------------------------------------------------------

  function refreshFromCurrentSource() {
    if (gridState.sourceMode === 'live' && gridState.livePayload) {
      gridState.dataset = buildLiveDataset(gridState.livePayload);
    } else {
      gridState.dataset = buildSimulatedDataset();
    }
    buildGridDOM();
  }

  async function loadLiveSymbol(symbol, expiration = null) {
    const sym = (symbol || '').trim().toUpperCase();
    if (!sym || gridState.loading) return;

    gridState.loading = true;
    const badge = $('gridSourceBadge');
    if (badge) badge.textContent = `Loading ${sym} (${tfLabelHuman(gridState.timeframe)})...`;

    try {
      const payload = await global.OptViz.Market.fetchHistory(
        sym,
        gridState.timeframe,
        expiration,
        gridState.strikeCount
      );
      gridState.sourceMode = 'live';
      gridState.livePayload = payload;
      gridState.hoverIdx = null;
      gridState.dataset = buildLiveDataset(payload);
      buildGridDOM();
    } catch (err) {
      gridState.sourceMode = 'sim';
      gridState.dataset = buildSimulatedDataset();
      buildGridDOM();
      const statusEl = $('marketStatusMsg');
      if (statusEl) {
        statusEl.textContent = `Strike Grid live fetch failed (${err.message}) — showing simulated candles`;
        statusEl.className = 'market-status-msg error';
      }
    } finally {
      gridState.loading = false;
    }
  }

  async function refreshLiveQuiet() {
    const sym =
      (gridState.livePayload && gridState.livePayload.symbol) ||
      (global.OptViz.Market && global.OptViz.Market.getSymbol());
    if (!sym || gridState.loading) return;
    const exp = gridState.livePayload ? gridState.livePayload.selectedExpiration : null;
    return loadLiveSymbol(sym, exp);
  }

  function onViewActivated() {
    gridState.active = true;
    const marketSym = global.OptViz.Market && global.OptViz.Market.getSymbol();
    if (marketSym && (!gridState.livePayload || gridState.livePayload.symbol !== marketSym)) {
      loadLiveSymbol(marketSym);
    } else if (!gridState.dataset) {
      refreshFromCurrentSource();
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
      attachSyncHover(stockCanvas, 10, 62);
    }

    document.querySelectorAll('[data-grid-tf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        gridState.timeframe = btn.dataset.gridTf;
        document.querySelectorAll('[data-grid-tf]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        if (gridState.sourceMode === 'live' && gridState.livePayload) {
          loadLiveSymbol(gridState.livePayload.symbol, gridState.livePayload.selectedExpiration);
        } else {
          refreshFromCurrentSource();
        }
      });
    });

    document.querySelectorAll('[data-grid-strikes]').forEach((btn) => {
      btn.addEventListener('click', () => {
        gridState.strikeCount = parseInt(btn.dataset.gridStrikes, 10) || 7;
        document.querySelectorAll('[data-grid-strikes]').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        if (gridState.sourceMode === 'live' && gridState.livePayload) {
          loadLiveSymbol(gridState.livePayload.symbol, gridState.livePayload.selectedExpiration);
        } else {
          refreshFromCurrentSource();
        }
      });
    });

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
      refreshFromCurrentSource();
    });
    $('btnGridOptBs').addEventListener('click', () => {
      gridState.optPricingMode = 'bs';
      $('btnGridOptBs').classList.add('active');
      $('btnGridOptHybrid').classList.remove('active');
      refreshFromCurrentSource();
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
        refreshFromCurrentSource();
      });
    });

    $('btnGridUseSim').addEventListener('click', () => {
      gridState.sourceMode = 'sim';
      refreshFromCurrentSource();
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
      if (gridState.active) refreshFromCurrentSource();
    },
    isActive: () => gridState.active,
  };
})(window);
