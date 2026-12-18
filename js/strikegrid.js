/**
 * OptViz Multi-Strike Options Performance Grid ("Strike Grid View")
 * 3-Column Synchronized Layout:
 *   - Left:  Separate mini price charts for each Call strike (High -> Low)
 *   - Center: Underlying Stock chart on the exact same timeframe + Strike Leverage Bars
 *   - Right: Separate mini price charts for each Put strike (High -> Low)
 *
 * Supports:
 *  - Live Alpaca SIP stock bars + bulk OPRA historical option bars (with BS gap-fill or pure BS)
 *  - Interactive Simulated Price Paths (Rally, Selloff, V-Reversal, Choppy, Earnings Gap, Random)
 *  - Synchronized hover crosshair across ALL charts simultaneously
 *  - Click any mini-chart to load that exact Call or Put straight into the Analyzer view
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const gridState = {
    active: false,
    sourceMode: 'sim', // 'live' | 'sim'
    timeframe: '5D', // '1D' | '5D' | '1M' | '3M'
    strikeCount: 7, // 5 | 7 | 9
    scaleMode: 'price', // 'price' | 'pct'
    optPricingMode: 'hybrid', // 'hybrid' (real OPRA + BS gap fill) | 'bs' (pure BS along real stock)
    simPreset: 'rally', // 'rally' | 'selloff' | 'v_reversal' | 'choppy' | 'earnings_gap' | 'random'
    seed: 42,
    hoverIdx: null,
    loading: false,
    livePayload: null,
    dataset: null, // normalized { symbol, isLive, feedLabel, expiration, expirations, dteEnd, times, labels, stockPrices, stockVols, strikes: [{ strike, isAtm, call, put }] }
  };

  let miniCanvasRegistry = []; // { canvas, series, meta }
  let renderRaf = null;

  // -------------------------------------------------------------------------
  // SEEDED PRNG & SIMULATED STOCK PATH GENERATOR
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
    if (tf === '1M_LIVE' || tf === '1D') {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    if (tf === '5D') {
      return (
        d.toLocaleDateString([], { month: 'short', day: 'numeric' }) +
        ' ' +
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  function buildSimulatedDataset() {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();

    const tfDaysMap = { '1M_LIVE': 0.35, '1D': 1, '5D': 5, '1M': 22, '3M': 65 };
    const tfPointsMap = { '1M_LIVE': 65, '1D': 78, '5D': 65, '1M': 66, '3M': 65 };
    const spanDays = tfDaysMap[gridState.timeframe] || 5;
    const nPts = tfPointsMap[gridState.timeframe] || 65;

    const endSpot = Math.max(5, appState.S || 100);
    const baseIvPct = Math.max(8, appState.iv || 32);
    const r = (appState.r || 4.5) / 100;
    const q = (appState.q || 0) / 100;
    const endDte = Math.max(2, Math.round(appState.dte || 30));

    // Seed deterministic per preset (except 'random' which bumps seed)
    const presetSeeds = {
      rally: 101,
      selloff: 202,
      v_reversal: 303,
      choppy: 404,
      earnings_gap: 505,
    };
    const seed = gridState.simPreset === 'random' ? gridState.seed : presetSeeds[gridState.simPreset] || 101;
    const rng = mulberry32(seed);

    // Scale move magnitude naturally with timeframe & IV
    const tfVol = (baseIvPct / 100) * Math.sqrt(spanDays / 252);
    const moveScale = Math.max(0.035, Math.min(0.24, tfVol * 1.45));

    // Build normalized log-return path ending at endSpot
    const raw = new Float64Array(nPts);
    let cur = 0;
    const gapIdx = Math.floor(nPts * 0.58);

    for (let i = 0; i < nPts; i++) {
      const u = i / Math.max(1, nPts - 1);
      const noise = gauss(rng) * (moveScale * 0.14);

      if (gridState.simPreset === 'rally') {
        const drift = (moveScale * 1.15) / nPts;
        cur += drift + noise * 0.8 + Math.sin(u * Math.PI * 3.5) * (moveScale * 0.015);
      } else if (gridState.simPreset === 'selloff') {
        const drift = (-moveScale * 1.15) / nPts;
        cur += drift + noise * 0.85;
      } else if (gridState.simPreset === 'v_reversal') {
        const slope = u < 0.48 ? -moveScale * 2.2 : moveScale * 2.7;
        cur += slope / nPts + noise * 0.7;
      } else if (gridState.simPreset === 'choppy') {
        cur = Math.sin(u * Math.PI * 5) * (moveScale * 0.25) + noise * 1.4;
      } else if (gridState.simPreset === 'earnings_gap') {
        if (i === gapIdx) {
          cur += moveScale * 1.15; // Overnight earnings pop!
        } else {
          cur += noise * 0.45;
        }
      } else {
        // random GBM
        cur += noise * 1.25;
      }
      raw[i] = cur;
    }

    // Anchor end price to current appState.S so strikes center nicely around S
    const offset = raw[nPts - 1];
    const stockPrices = new Array(nPts);
    const stockVols = new Array(nPts);
    const times = new Array(nPts);
    const labels = new Array(nPts);

    const now = new Date();
    for (let i = 0; i < nPts; i++) {
      const frac = i / Math.max(1, nPts - 1);
      const px = Math.max(1, endSpot * Math.exp(raw[i] - offset));
      stockPrices[i] = Number(px.toFixed(2));
      const vSpike = gridState.simPreset === 'earnings_gap' && i === gapIdx ? 3.5 : 1;
      stockVols[i] = Math.round((40 + rng() * 60) * vSpike);

      const msBack = (1 - frac) * spanDays * 24 * 60 * 60 * 1000;
      const dt = new Date(now.getTime() - msBack);
      times[i] = dt.toISOString();
      labels[i] = fmtTimeLabel(dt, gridState.timeframe);
    }

    // Generate N strikes centered around rounded ATM of current spot
    const step = niceStrikeStep(endSpot);
    const atmStrike = Math.round(endSpot / step) * step;
    const half = Math.floor(gridState.strikeCount / 2);
    const strikeList = [];
    for (let k = -half; k <= half; k++) {
      const val = Number((atmStrike + k * step).toFixed(2));
      if (val > 0) strikeList.push(val);
    }

    // Price every Call & Put strike along the exact same time axis (including DTE decay + Earnings IV crush!)
    const strikes = strikeList.map((strike) => {
      const makeSeries = (right) => {
        const prices = new Array(nPts);
        const pcts = new Array(nPts);
        const realMask = new Array(nPts).fill(false);
        let lastDelta = 0;
        let lastIv = baseIvPct;

        for (let i = 0; i < nPts; i++) {
          const frac = i / Math.max(1, nPts - 1);
          const barDte = Math.max(0.25, endDte + (1 - frac) * spanDays);
          // For earnings_gap preset, simulate IV creeping up before gapIdx and crushing right at gapIdx!
          let barIvPct = baseIvPct;
          if (gridState.simPreset === 'earnings_gap') {
            if (i < gapIdx) {
              const ramp = 1 + 0.45 * (i / Math.max(1, gapIdx));
              barIvPct = baseIvPct * ramp;
            } else {
              barIvPct = baseIvPct * 0.72; // IV crush!
            }
          }
          // Subtle realistic smile/skew by moneyness
          const moneyness = (strike - stockPrices[i]) / stockPrices[i];
          const skewAdj = right === 'put' ? Math.max(0, -moneyness * 14) : Math.max(0, moneyness * 6);
          const sigma = Math.max(0.05, (barIvPct + skewAdj) / 100);

          const m = M.priceLeg({
            type: right,
            S: stockPrices[i],
            K: strike,
            T: barDte / 365,
            sigma,
            r,
            q,
          });
          const px = Math.max(0.01, Number(m.price.toFixed(2)));
          prices[i] = px;
          lastDelta = m.delta;
          lastIv = sigma * 100;
        }

        const p0 = Math.max(0.01, prices[0]);
        for (let i = 0; i < nPts; i++) {
          pcts[i] = ((prices[i] - p0) / p0) * 100;
        }

        return {
          symbol: `SIM $${strike}${right === 'call' ? 'C' : 'P'}`,
          strike,
          right,
          dte: endDte,
          expiration: appState.anchorExpDate || '',
          prices,
          pcts,
          realMask,
          realCount: 0,
          open: prices[0],
          close: prices[nPts - 1],
          changePct: pcts[nPts - 1],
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

    // Order HIGHEST strike at top -> LOWEST strike at bottom to align spatially with Stock chart Y-axis!
    strikes.sort((a, b) => b.strike - a.strike);

    const presetNames = {
      rally: 'Simulated · Bull Rally',
      selloff: 'Simulated · Selloff',
      v_reversal: 'Simulated · V-Reversal',
      choppy: 'Simulated · Choppy Range',
      earnings_gap: 'Simulated · Earnings Gap & IV Crush',
      random: 'Simulated · Random Walk',
    };

    return {
      symbol: ($('tickerInput')?.value || '').trim().toUpperCase() || 'SIM',
      isLive: false,
      feedLabel: presetNames[gridState.simPreset] || 'Simulated Path',
      expiration: appState.anchorExpDate || `${endDte} DTE`,
      expirations: [],
      dteEnd: endDte,
      times,
      labels,
      stockPrices,
      stockVols,
      strikes,
    };
  }

  function buildLiveDataset(payload) {
    const M = global.OptViz.Math;
    const appState = global.OptViz.App.getState();
    const r = (appState.r || 4.5) / 100;
    const q = (appState.q || 0) / 100;

    const sBars = payload.stockBars || [];
    const nPts = sBars.length;
    if (!nPts) return buildSimulatedDataset();

    const times = sBars.map((b) => b.t);
    const labels = sBars.map((b) => fmtTimeLabel(b.t, payload.timeframe));
    const stockPrices = sBars.map((b) => Number(b.c));
    const stockVols = sBars.map((b) => Number(b.v || 0));

    // Append real-time SIP snapshot tick if spot moved since the last closed bar (live mid-candle updates!)
    if (payload.spot > 0 && Math.abs(payload.spot - stockPrices[stockPrices.length - 1]) > 0.005) {
      const nowIso = new Date().toISOString();
      times.push(nowIso);
      labels.push('Live');
      stockPrices.push(Number(payload.spot));
      stockVols.push(0);
    }
    const nPtsFinal = stockPrices.length;

    // Timestamp lookup helper (epoch ms)
    const stockEpochs = times.map((t) => new Date(t).getTime());
    const expDate = payload.selectedExpiration;
    const expEpoch = expDate ? new Date(expDate + 'T21:00:00Z').getTime() : stockEpochs[nPtsFinal - 1] + 14 * 86400000;

    // Find ATM strike closest to latest spot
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

        // Index real OPRA bar closes by exact timestamp (or nearest within half bar interval)
        const realMap = new Map();
        (cObj.bars || []).forEach((ob) => {
          realMap.set(new Date(ob.t).getTime(), Number(ob.c));
        });

        const ivPct = cObj.iv && cObj.iv > 1 ? cObj.iv : Math.max(15, appState.iv || 32);
        const sigma = ivPct / 100;

        const prices = new Array(nPtsFinal);
        const pcts = new Array(nPtsFinal);
        const realMask = new Array(nPtsFinal).fill(false);
        let realCount = 0;

        for (let i = 0; i < nPtsFinal; i++) {
          const ep = stockEpochs[i];
          const barDte = Math.max(0.02, (expEpoch - ep) / (1000 * 60 * 60 * 24));
          const bsPx = Math.max(
            0.01,
            M.priceLeg({
              type: right,
              S: stockPrices[i],
              K: row.strike,
              T: barDte / 365,
              sigma,
              r,
              q,
            }).price
          );

          if (gridState.optPricingMode === 'hybrid' && realMap.has(ep)) {
            prices[i] = Number(realMap.get(ep).toFixed(2));
            realMask[i] = true;
            realCount++;
          } else {
            prices[i] = Number(bsPx.toFixed(2));
          }
        }

        // Anchor the last point to live current OPRA mid if available
        if (gridState.optPricingMode === 'hybrid' && cObj.mid > 0) {
          prices[nPtsFinal - 1] = Number(cObj.mid.toFixed(2));
        }

        const p0 = Math.max(0.01, prices[0]);
        for (let i = 0; i < nPtsFinal; i++) {
          pcts[i] = ((prices[i] - p0) / p0) * 100;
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
          prices,
          pcts,
          realMask,
          realCount,
          open: prices[0],
          close: prices[nPtsFinal - 1],
          changePct: pcts[nPtsFinal - 1],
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

    // Highest strike on top -> lowest on bottom to mirror center Stock chart Y-axis
    strikes.sort((a, b) => b.strike - a.strike);

    return {
      symbol: payload.symbol,
      isLive: true,
      feedLabel: `Alpaca ${(payload.feed || 'sip').toUpperCase()} · ${(payload.optionsFeed || 'opra').toUpperCase()} (${payload.barTimeframe})`,
      expiration: payload.selectedExpiration,
      expirations: payload.expirations || [],
      dteEnd: strikes[0]?.call?.dte ?? strikes[0]?.put?.dte ?? 7,
      times,
      labels,
      stockPrices,
      stockVols,
      strikes,
    };
  }

  // -------------------------------------------------------------------------
  // CANVAS RENDERERS (Center Stock Chart + Mini Call/Put Charts + Leverage Bars)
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

  function renderCenterStockChart() {
    const canvas = $('gridStockCanvas');
    const ds = gridState.dataset;
    if (!canvas || !ds || !ds.stockPrices.length) return;

    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';

    const prices = ds.stockPrices;
    const vols = ds.stockVols;
    const n = prices.length;
    const pOpen = prices[0];
    const pLast = prices[n - 1];
    const isUp = pLast >= pOpen;

    const pad = { top: 22, right: 56, bottom: 26, left: 14 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    // Include strike levels slightly in Y bounds if close to price range
    let minP = Math.min(...prices);
    let maxP = Math.max(...prices);
    const strikeVals = ds.strikes.map((s) => s.strike);
    const sMinK = Math.min(...strikeVals);
    const sMaxK = Math.max(...strikeVals);
    // Blend visible strikes smoothly so horizontal strike lines show cleanly
    minP = Math.min(minP, sMinK);
    maxP = Math.max(maxP, sMaxK);
    const span = Math.max(0.5, maxP - minP);
    minP -= span * 0.08;
    maxP += span * 0.08;

    const xToPx = (idx) => pad.left + (idx / Math.max(1, n - 1)) * plotW;
    const yToPx = (val) => pad.top + (1 - (val - minP) / (maxP - minP)) * plotH;

    // Horizontal Strike Reference Lines across the Stock Chart!
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ds.strikes.forEach((row) => {
      const py = yToPx(row.strike);
      if (py < pad.top - 2 || py > pad.top + plotH + 2) return;
      ctx.save();
      ctx.setLineDash(row.isAtm ? [4, 3] : [2, 4]);
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      ctx.strokeStyle = row.isAtm
        ? 'rgba(56, 189, 248, 0.55)'
        : isDark
          ? 'rgba(148, 163, 184, 0.16)'
          : 'rgba(15, 23, 42, 0.14)';
      ctx.lineWidth = row.isAtm ? 1.25 : 1;
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = row.isAtm ? '#38bdf8' : isDark ? '#94a3b8' : '#64748b';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('$' + row.strike, pad.left + plotW + 6, py);
    });

    // Subtle volume histogram along bottom 18%
    const maxV = Math.max(1, ...vols);
    const barW = Math.max(1.5, (plotW / n) * 0.65);
    ctx.fillStyle = isDark ? 'rgba(148, 163, 184, 0.15)' : 'rgba(15, 23, 42, 0.09)';
    for (let i = 0; i < n; i++) {
      const bh = (vols[i] / maxV) * (plotH * 0.18);
      ctx.fillRect(xToPx(i) - barW / 2, pad.top + plotH - bh, barW, bh);
    }

    // Open price baseline
    const openPy = yToPx(pOpen);
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pad.left, openPy);
    ctx.lineTo(pad.left + plotW, openPy);
    ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.25)' : 'rgba(15, 23, 42, 0.22)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    // Main Stock Area & Line
    const strokeCol = isUp ? '#10b981' : '#f43f5e';
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    grad.addColorStop(0, isUp ? 'rgba(16, 185, 129, 0.26)' : 'rgba(244, 63, 94, 0.26)');
    grad.addColorStop(1, 'rgba(16, 185, 129, 0.0)');

    ctx.beginPath();
    ctx.moveTo(xToPx(0), pad.top + plotH);
    for (let i = 0; i < n; i++) ctx.lineTo(xToPx(i), yToPx(prices[i]));
    ctx.lineTo(xToPx(n - 1), pad.top + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const px = xToPx(i);
      const py = yToPx(prices[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = 2.4;
    ctx.stroke();

    // X-axis timestamp ticks (start, mid, end — 3 clean labels prevent crowding on any viewport)
    ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    [0, Math.floor((n - 1) * 0.5), n - 1].forEach((idx, k) => {
      ctx.textAlign = k === 0 ? 'left' : k === 2 ? 'right' : 'center';
      ctx.fillText(ds.labels[idx] || '', xToPx(idx), pad.top + plotH + 7);
    });

    // Synchronized Hover Crosshair
    const activeIdx = gridState.hoverIdx != null ? gridState.hoverIdx : n - 1;
    const hx = xToPx(activeIdx);
    const hy = yToPx(prices[activeIdx]);

    if (gridState.hoverIdx != null) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.45)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
    }

    ctx.beginPath();
    ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = strokeCol;
    ctx.fill();
    ctx.strokeStyle = isDark ? '#080c14' : '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Update Center Stock Header & Synced Inspector
    const activePrice = prices[activeIdx];
    const chg = activePrice - pOpen;
    const chgPct = pOpen > 0 ? (chg / pOpen) * 100 : 0;
    const dollarSign = chg >= 0 ? '+$' : '-$';
    const pctSign = chgPct >= 0 ? '+' : '';

    $('gridStockTitle').textContent = `${ds.symbol} Underlying`;
    $('gridStockPrice').textContent = '$' + activePrice.toFixed(2);
    const chgEl = $('gridStockChange');
    chgEl.textContent = `${dollarSign}${Math.abs(chg).toFixed(2)} (${pctSign}${chgPct.toFixed(2)}%)`;
    chgEl.className = 'mono ' + (chg >= 0 ? 'pos' : 'neg');
    $('gridTimeLabel').textContent =
      gridState.hoverIdx != null
        ? `Scrubbing: ${ds.labels[activeIdx]}`
        : `${gridState.timeframe} · ${ds.labels[0]} → ${ds.labels[n - 1]}`;
  }

  function renderMiniChart(entry) {
    const { canvas, series, headerPriceEl, headerPctEl, footerEl } = entry;
    if (!canvas || !series) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const isDark = global.OptViz.App.getState().theme === 'dark';
    const usePct = gridState.scaleMode === 'pct';

    const vals = usePct ? series.pcts : series.prices;
    const n = vals.length;
    const activeIdx = gridState.hoverIdx != null ? Math.min(n - 1, gridState.hoverIdx) : n - 1;
    const activePrice = series.prices[activeIdx];
    const activePct = series.pcts[activeIdx];
    const isUp = activePct >= 0;

    // Update live card readouts
    headerPriceEl.textContent = '$' + activePrice.toFixed(2);
    headerPctEl.textContent = `${activePct >= 0 ? '+' : ''}${activePct.toFixed(1)}%`;
    headerPctEl.className = 'mini-pct mono ' + (isUp ? 'pos' : 'neg');

    if (footerEl) {
      const realTag =
        gridState.dataset.isLive && series.realCount > 0
          ? ` · ${series.realCount} prints`
          : '';
      footerEl.textContent = `Δ ${(series.delta >= 0 ? '+' : '') + series.delta.toFixed(2)} · IV ${series.iv.toFixed(0)}%${realTag}`;
    }

    const pad = { top: 8, right: 6, bottom: 8, left: 6 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    let minV = Math.min(...vals);
    let maxV = Math.max(...vals);
    if (usePct) {
      minV = Math.min(minV, 0);
      maxV = Math.max(maxV, 0);
    }
    const span = Math.max(1e-3, maxV - minV);
    minV -= span * 0.1;
    maxV += span * 0.12;

    const xToPx = (i) => pad.left + (i / Math.max(1, n - 1)) * plotW;
    const yToPx = (v) => pad.top + (1 - (v - minV) / (maxV - minV)) * plotH;

    // Baseline (open price / 0%)
    const baseVal = usePct ? 0 : series.prices[0];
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

    const lineCol = isUp ? '#10b981' : '#f43f5e';
    const fillGrad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    fillGrad.addColorStop(0, isUp ? 'rgba(16, 185, 129, 0.22)' : 'rgba(244, 63, 94, 0.22)');
    fillGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    ctx.beginPath();
    ctx.moveTo(xToPx(0), pad.top + plotH);
    for (let i = 0; i < n; i++) ctx.lineTo(xToPx(i), yToPx(vals[i]));
    ctx.lineTo(xToPx(n - 1), pad.top + plotH);
    ctx.closePath();
    ctx.fillStyle = fillGrad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const px = xToPx(i);
      const py = yToPx(vals[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = lineCol;
    ctx.lineWidth = 1.9;
    ctx.stroke();

    // Subtle bright dots on actual OPRA trade prints (if live hybrid)
    if (gridState.dataset.isLive && series.realCount > 0 && series.realCount < n) {
      ctx.fillStyle = '#38bdf8';
      for (let i = 0; i < n; i++) {
        if (series.realMask[i]) {
          ctx.beginPath();
          ctx.arc(xToPx(i), yToPx(vals[i]), 1.7, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Synchronized Hover Crosshair & Dot
    const hx = xToPx(activeIdx);
    const hy = yToPx(vals[activeIdx]);
    if (gridState.hoverIdx != null) {
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.strokeStyle = isDark ? 'rgba(226, 232, 240, 0.4)' : 'rgba(15, 23, 42, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(hx, hy, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = lineCol;
    ctx.fill();
    ctx.strokeStyle = isDark ? '#080c14' : '#ffffff';
    ctx.lineWidth = 1.3;
    ctx.stroke();
  }

  function renderLeverageComparison() {
    const wrap = $('gridLeverageBars');
    const ds = gridState.dataset;
    if (!wrap || !ds) return;

    const idx = gridState.hoverIdx != null ? gridState.hoverIdx : ds.stockPrices.length - 1;
    let maxMag = 10;
    ds.strikes.forEach((row) => {
      if (row.call) maxMag = Math.max(maxMag, Math.abs(row.call.pcts[idx] || 0));
      if (row.put) maxMag = Math.max(maxMag, Math.abs(row.put.pcts[idx] || 0));
    });

    let html = '';
    ds.strikes.forEach((row) => {
      const cPct = row.call ? row.call.pcts[idx] : null;
      const pPct = row.put ? row.put.pcts[idx] : null;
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
      if (!ds || !ds.stockPrices.length) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const pw = Math.max(10, rect.width - padLeft - padRight);
      const frac = Math.min(1, Math.max(0, (x - padLeft) / pw));
      const idx = Math.round(frac * (ds.stockPrices.length - 1));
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
  // BUILD DOM MINI-CHART CARDS (Left = Calls, Right = Puts)
  // -------------------------------------------------------------------------

  function openStrikeInAnalyzer(series) {
    const ds = gridState.dataset;
    if (!ds || !series) return;
    const spot = ds.stockPrices[ds.stockPrices.length - 1];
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
    // Switch cleanly back to Analyzer view so user sees full Payoff, Greeks & 3D Surface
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

    // Update toolbar meta & expiration selector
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

    const lastSpot = ds.stockPrices[ds.stockPrices.length - 1];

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
      attachSyncHover(canvas, 6, 6);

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
  // PUBLIC LOADING & CONTROLS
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
    if (badge) badge.textContent = `Loading ${sym} (${gridState.timeframe})...`;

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
      // Fallback cleanly to simulator while displaying clear status
      gridState.sourceMode = 'sim';
      gridState.dataset = buildSimulatedDataset();
      buildGridDOM();
      const statusEl = $('marketStatusMsg');
      if (statusEl) {
        statusEl.textContent = `Strike Grid live fetch failed (${err.message}) — showing simulated path`;
        statusEl.className = 'market-status-msg error';
      }
    } finally {
      gridState.loading = false;
    }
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
      attachSyncHover(stockCanvas, 14, 56);
    }

    // Timeframe pills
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

    // Strike count pills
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

    // Scale toggle: Price ($) vs % Return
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

    // Option History Mode (Live only): OPRA + BS fill vs Pure BS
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

    // Expiration dropdown (Live only)
    $('gridExpSelect').addEventListener('change', (e) => {
      if (gridState.livePayload) {
        loadLiveSymbol(gridState.livePayload.symbol, e.target.value);
      }
    });

    // Simulated regime presets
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

    // Switch back to Simulator button when in Live mode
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

  async function refreshLiveQuiet() {
    const sym =
      (gridState.livePayload && gridState.livePayload.symbol) ||
      (global.OptViz.Market && global.OptViz.Market.getSymbol());
    if (!sym || gridState.loading) return;
    const exp = gridState.livePayload ? gridState.livePayload.selectedExpiration : null;
    return loadLiveSymbol(sym, exp);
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
