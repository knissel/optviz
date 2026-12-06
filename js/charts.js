/**
 * High-DPI Interactive Canvas Chart Renderers
 * - PayoffChart: Live P&L / Value curve, Expiry payoff, ghost time slices, probability bell, drag-to-scrub S
 * - GreekChart: Individual Greek curve (with comparison curve) OR synchronized 2x2 Delta/Gamma/Theta/Vega grid
 * - LabChart: Time Decay curve (drag DTE), IV Sensitivity curve (drag IV), and 2D P&L Heatmaps (S x Time, S x IV)
 */
(function (global) {
  'use strict';

  const THEMES = {
    dark: {
      bg: '#0d1320',
      grid: 'rgba(148, 163, 184, 0.10)',
      gridStrong: 'rgba(148, 163, 184, 0.25)',
      text: '#94a3b8',
      textStrong: '#e2e8f0',
      textMuted: '#64748b',
      profit: '#10b981',
      profitFill: 'rgba(16, 185, 129, 0.16)',
      loss: '#f43f5e',
      lossFill: 'rgba(244, 63, 94, 0.16)',
      expiry: '#94a3b8',
      valueLine: '#38bdf8',
      valueFill: 'rgba(56, 189, 248, 0.14)',
      intrinsicFill: 'rgba(16, 185, 129, 0.18)',
      extrinsicFill: 'rgba(167, 139, 250, 0.22)',
      spotLine: '#f8fafc',
      strikeLine: 'rgba(245, 158, 11, 0.55)',
      strikeBg: 'rgba(245, 158, 11, 0.16)',
      strikeText: '#fbbf24',
      beColor: '#38bdf8',
      probFill: 'rgba(99, 102, 241, 0.13)',
      probStroke: 'rgba(129, 140, 248, 0.35)',
      ghost1: 'rgba(56, 189, 248, 0.42)',
      ghost2: 'rgba(167, 139, 250, 0.38)',
      crosshair: 'rgba(226, 232, 240, 0.35)',
      tooltipBg: 'rgba(15, 23, 42, 0.96)',
      tooltipBorder: 'rgba(148, 163, 184, 0.25)',
      greeks: {
        delta: { stroke: '#38bdf8', fill: 'rgba(56, 189, 248, 0.14)' },
        gamma: { stroke: '#f59e0b', fill: 'rgba(245, 158, 11, 0.14)' },
        theta: { stroke: '#fb7185', fill: 'rgba(251, 113, 133, 0.14)' },
        vega: { stroke: '#a78bfa', fill: 'rgba(167, 139, 250, 0.14)' },
        rho: { stroke: '#2dd4bf', fill: 'rgba(45, 212, 191, 0.14)' },
      },
    },
    light: {
      bg: '#ffffff',
      grid: 'rgba(15, 23, 42, 0.07)',
      gridStrong: 'rgba(15, 23, 42, 0.22)',
      text: '#475569',
      textStrong: '#0f172a',
      textMuted: '#64748b',
      profit: '#059669',
      profitFill: 'rgba(5, 150, 105, 0.13)',
      loss: '#e11d48',
      lossFill: 'rgba(225, 29, 72, 0.12)',
      expiry: '#475569',
      valueLine: '#0284c7',
      valueFill: 'rgba(2, 132, 199, 0.12)',
      intrinsicFill: 'rgba(5, 150, 105, 0.16)',
      extrinsicFill: 'rgba(124, 58, 237, 0.16)',
      spotLine: '#0f172a',
      strikeLine: 'rgba(217, 119, 6, 0.55)',
      strikeBg: 'rgba(245, 158, 11, 0.15)',
      strikeText: '#b45309',
      beColor: '#0284c7',
      probFill: 'rgba(79, 70, 229, 0.08)',
      probStroke: 'rgba(79, 70, 229, 0.28)',
      ghost1: 'rgba(2, 132, 199, 0.40)',
      ghost2: 'rgba(124, 58, 237, 0.35)',
      crosshair: 'rgba(15, 23, 42, 0.30)',
      tooltipBg: 'rgba(255, 255, 255, 0.97)',
      tooltipBorder: 'rgba(15, 23, 42, 0.16)',
      greeks: {
        delta: { stroke: '#0284c7', fill: 'rgba(2, 132, 199, 0.12)' },
        gamma: { stroke: '#d97706', fill: 'rgba(217, 119, 6, 0.12)' },
        theta: { stroke: '#e11d48', fill: 'rgba(225, 29, 72, 0.12)' },
        vega: { stroke: '#7c3aed', fill: 'rgba(124, 58, 237, 0.12)' },
        rho: { stroke: '#0d9488', fill: 'rgba(13, 148, 136, 0.12)' },
      },
    },
  };

  function getTheme(mode) {
    return THEMES[mode] || THEMES.dark;
  }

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

  function niceTicks(min, max, targetCount = 6) {
    if (!isFinite(min) || !isFinite(max) || max <= min) {
      return [min || 0];
    }
    const span = max - min;
    const rawStep = span / Math.max(2, targetCount);
    const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / mag;
    let step;
    if (norm < 1.5) step = 1 * mag;
    else if (norm < 3) step = 2 * mag;
    else if (norm < 7) step = 5 * mag;
    else step = 10 * mag;

    const start = Math.ceil(min / step) * step;
    const ticks = [];
    for (let v = start; v <= max + step * 1e-6; v += step) {
      ticks.push(Math.abs(v) < 1e-10 ? 0 : v);
    }
    return ticks;
  }

  function fmtCurrency(val, compact = false) {
    const sign = val < -0.004 ? '-' : '';
    const abs = Math.abs(val);
    if (compact && abs >= 1000) {
      return sign + '$' + (abs / 1000).toFixed(1) + 'k';
    }
    if (abs >= 100) return sign + '$' + abs.toFixed(0);
    if (abs >= 10) return sign + '$' + abs.toFixed(1);
    return sign + '$' + abs.toFixed(2);
  }

  function fmtSignedCurrency(val) {
    const sign = val > 0.004 ? '+' : val < -0.004 ? '-' : '';
    const abs = Math.abs(val);
    if (abs >= 1000) return sign + '$' + abs.toLocaleString(undefined, { maximumFractionDigits: 0 });
    return sign + '$' + abs.toFixed(2);
  }

  function fmtGreekNum(key, val, mult) {
    if (key === 'delta') return (val >= 0 ? '+' : '') + val.toFixed(3);
    if (key === 'gamma') return val.toFixed(4);
    if (key === 'theta') return fmtSignedCurrency(val * mult);
    if (key === 'vega') return fmtSignedCurrency(val * mult);
    if (key === 'rho') return fmtSignedCurrency(val * mult);
    return val.toFixed(3);
  }

  function drawPill(ctx, text, cx, cy, bg, fg, border = null) {
    ctx.save();
    ctx.font = '600 10.5px "JetBrains Mono", ui-monospace, monospace';
    const tw = ctx.measureText(text).width;
    const px = 6;
    const h = 18;
    const w = tw + px * 2;
    const x = cx - w / 2;
    const y = cy - h / 2;
    const r = 4;

    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fillStyle = bg;
    ctx.fill();
    if (border) {
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }

  /**
   * Compute dynamic stock price chart bounds [minS, maxS] covering spot, strikes, and expected move.
   */
  function computeSpotRange(state) {
    const M = global.OptViz.Math;
    const strikes = state.legs
      .filter((l) => l.type !== 'stock')
      .map((l) => l.strike);
    const center = state.S;
    const allRef = [center, state.entry.S, ...strikes];
    const minRef = Math.min(...allRef);
    const maxRef = Math.max(...allRef);
    const effSig = M.effectiveSigma(state.iv, Math.max(state.dte, 15), state.event);
    const sigmaMove = state.S * effSig * Math.sqrt(Math.max(state.dte, 15) / 365);
    const pad = Math.max(center * 0.26, sigmaMove * 1.65, (maxRef - minRef) * 0.45 + 12);

    const minS = Math.max(1, Math.floor((minRef - pad) / 5) * 5);
    const maxS = Math.ceil((maxRef + pad) / 5) * 5;
    return { minS, maxS };
  }

  /**
   * 1. MAIN PAYOFF & VALUE CHART
   */
  function renderPayoffChart(canvas, state, hoverX) {
    const { ctx, w, h } = setupCanvas(canvas);
    const theme = getTheme(state.theme);
    const M = global.OptViz.Math;
    const mult = state.perContract ? 100 : 1;

    const pad = { top: 28, right: 24, bottom: 34, left: 66 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    const { minS, maxS } = computeSpotRange(state);
    const effSigNow = M.effectiveSigma(state.iv, state.dte, state.event);
    const params = {
      S: state.S,
      T: state.dte / 365,
      sigma: effSigNow,
      r: state.r / 100,
      q: state.q / 100,
    };

    const samples = 220;
    const xs = new Float64Array(samples + 1);
    const yNow = new Float64Array(samples + 1);
    const yExp = new Float64Array(samples + 1);
    const yGhost1 = state.showTimeSlices && state.dte > 4 ? new Float64Array(samples + 1) : null;
    const yGhost2 = state.showTimeSlices && state.dte > 10 ? new Float64Array(samples + 1) : null;

    const dteHalf = state.dte * 0.5;
    const dteQuarter = state.dte * 0.15;
    const tHalf = dteHalf / 365;
    const tQuarter = dteQuarter / 365;
    const sigHalf = M.effectiveSigma(state.iv, dteHalf, state.event);
    const sigQuarter = M.effectiveSigma(state.iv, dteQuarter, state.event);

    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i <= samples; i++) {
      const s = minS + ((maxS - minS) * i) / samples;
      xs[i] = s;
      const evNow = M.evaluatePosition(state.legs, { ...params, S: s });
      const evExp = M.evaluatePosition(state.legs, { ...params, S: s, T: 0 });
      const valNow = (state.payoffMode === 'pnl' ? evNow.pnl : evNow.value) * mult;
      const valExp = (state.payoffMode === 'pnl' ? evExp.pnl : evExp.value) * mult;
      yNow[i] = valNow;
      yExp[i] = valExp;

      if (valNow < minY) minY = valNow;
      if (valNow > maxY) maxY = valNow;
      if (valExp < minY) minY = valExp;
      if (valExp > maxY) maxY = valExp;

      if (yGhost1) {
        const evG1 = M.evaluatePosition(state.legs, { ...params, S: s, T: tHalf, sigma: sigHalf });
        yGhost1[i] = (state.payoffMode === 'pnl' ? evG1.pnl : evG1.value) * mult;
      }
      if (yGhost2) {
        const evG2 = M.evaluatePosition(state.legs, { ...params, S: s, T: tQuarter, sigma: sigQuarter });
        yGhost2[i] = (state.payoffMode === 'pnl' ? evG2.pnl : evG2.value) * mult;
      }
    }

    if (state.payoffMode === 'pnl') {
      minY = Math.min(minY, -1 * mult);
      maxY = Math.max(maxY, 1 * mult);
    }
    const ySpan = Math.max(1e-3, maxY - minY);
    minY -= ySpan * 0.12;
    maxY += ySpan * 0.14;

    const xToPx = (s) => pad.left + ((s - minS) / (maxS - minS)) * plotW;
    const yToPx = (y) => pad.top + (1 - (y - minY) / (maxY - minY)) * plotH;
    const pxToX = (px) => minS + ((px - pad.left) / plotW) * (maxS - minS);

    // 1. Grid lines & axis ticks
    const yTicks = niceTicks(minY, maxY, 6);
    const xTicks = niceTicks(minS, maxS, 8);

    ctx.font = '500 11px "JetBrains Mono", ui-monospace, monospace';
    ctx.lineWidth = 1;

    yTicks.forEach((yv) => {
      const py = yToPx(yv);
      if (py < pad.top - 2 || py > pad.top + plotH + 2) return;
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      const isZero = Math.abs(yv) < 1e-6;
      ctx.strokeStyle = isZero ? theme.gridStrong : theme.grid;
      ctx.lineWidth = isZero ? 1.25 : 1;
      ctx.stroke();

      ctx.fillStyle = isZero ? theme.textStrong : theme.text;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtCurrency(yv, true), pad.left - 10, py);
    });

    xTicks.forEach((xv) => {
      const px = xToPx(xv);
      if (px < pad.left - 2 || px > pad.left + plotW + 2) return;
      ctx.beginPath();
      ctx.moveTo(px, pad.top);
      ctx.lineTo(px, pad.top + plotH);
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = theme.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('$' + Math.round(xv), px, pad.top + plotH + 9);
    });

    // Clip to plot area for curves
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, plotH);
    ctx.clip();

    // 2. Probability Bell Curve & 1-Sigma Expected Move Band
    if (state.showProbBell && state.dte > 0 && effSigNow > 0) {
      const sigmaMove = state.S * effSigNow * Math.sqrt(state.dte / 365);
      const low1 = Math.max(minS, state.S - sigmaMove);
      const high1 = Math.min(maxS, state.S + sigmaMove);

      // Subtle 1-sigma band
      ctx.fillStyle = theme.probFill;
      ctx.fillRect(xToPx(low1), pad.top, xToPx(high1) - xToPx(low1), plotH);

      // Log-normal PDF silhouette at bottom 24% of chart
      let maxPdf = 0;
      const pdfs = new Float64Array(samples + 1);
      for (let i = 0; i <= samples; i++) {
        pdfs[i] = M.logNormalPDF(xs[i], params);
        if (pdfs[i] > maxPdf) maxPdf = pdfs[i];
      }
      if (maxPdf > 0) {
        const bellH = plotH * 0.24;
        const baseY = pad.top + plotH;
        ctx.beginPath();
        ctx.moveTo(xToPx(xs[0]), baseY);
        for (let i = 0; i <= samples; i++) {
          ctx.lineTo(xToPx(xs[i]), baseY - (pdfs[i] / maxPdf) * bellH);
        }
        ctx.lineTo(xToPx(xs[samples]), baseY);
        ctx.closePath();
        ctx.fillStyle = theme.probFill;
        ctx.fill();

        ctx.beginPath();
        for (let i = 0; i <= samples; i++) {
          const px = xToPx(xs[i]);
          const py = baseY - (pdfs[i] / maxPdf) * bellH;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = theme.probStroke;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    // 3. Strike vertical reference lines
    const uniqueStrikes = Array.from(
      new Set(state.legs.filter((l) => l.type !== 'stock').map((l) => l.strike))
    );
    uniqueStrikes.forEach((k) => {
      const px = xToPx(k);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(px, pad.top);
      ctx.lineTo(px, pad.top + plotH);
      ctx.strokeStyle = theme.strikeLine;
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.restore();
    });

    // 4. Shaded Profit / Loss areas for current curve
    const zeroPx = yToPx(0);
    if (state.payoffMode === 'pnl') {
      // Profit clip (above zero)
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, Math.max(0, zeroPx - pad.top));
      ctx.clip();
      ctx.beginPath();
      ctx.moveTo(xToPx(xs[0]), zeroPx);
      for (let i = 0; i <= samples; i++) {
        ctx.lineTo(xToPx(xs[i]), yToPx(yNow[i]));
      }
      ctx.lineTo(xToPx(xs[samples]), zeroPx);
      ctx.closePath();
      ctx.fillStyle = theme.profitFill;
      ctx.fill();
      ctx.restore();

      // Loss clip (below zero)
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, zeroPx, plotW, Math.max(0, pad.top + plotH - zeroPx));
      ctx.clip();
      ctx.beginPath();
      ctx.moveTo(xToPx(xs[0]), zeroPx);
      for (let i = 0; i <= samples; i++) {
        ctx.lineTo(xToPx(xs[i]), yToPx(yNow[i]));
      }
      ctx.lineTo(xToPx(xs[samples]), zeroPx);
      ctx.closePath();
      ctx.fillStyle = theme.lossFill;
      ctx.fill();
      ctx.restore();
    } else {
      ctx.beginPath();
      ctx.moveTo(xToPx(xs[0]), pad.top + plotH);
      for (let i = 0; i <= samples; i++) {
        ctx.lineTo(xToPx(xs[i]), yToPx(yNow[i]));
      }
      ctx.lineTo(xToPx(xs[samples]), pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = theme.valueFill;
      ctx.fill();
    }

    // 5. Ghost Time-Slice Curves (50% DTE & 15% DTE)
    const drawCurve = (arr, color, width, dash = []) => {
      ctx.save();
      ctx.setLineDash(dash);
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const px = xToPx(xs[i]);
        const py = yToPx(arr[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.restore();
    };

    if (yGhost1) drawCurve(yGhost1, theme.ghost1, 1.35, [2, 4]);
    if (yGhost2) drawCurve(yGhost2, theme.ghost2, 1.35, [2, 4]);

    // 6. Expiration Hockey-Stick Curve
    drawCurve(yExp, theme.expiry, 1.8, [6, 5]);

    // 7. Live Today Curve (two-tone emerald/rose in P&L mode)
    if (state.payoffMode === 'pnl') {
      // Profit stroke
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, Math.max(0, zeroPx - pad.top + 1));
      ctx.clip();
      drawCurve(yNow, theme.profit, 2.8);
      ctx.restore();

      // Loss stroke
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, zeroPx - 1, plotW, Math.max(0, pad.top + plotH - zeroPx + 2));
      ctx.clip();
      drawCurve(yNow, theme.loss, 2.8);
      ctx.restore();
    } else {
      drawCurve(yNow, theme.valueLine, 2.8);
    }

    // 8. Breakeven Markers (in P&L mode)
    if (state.payoffMode === 'pnl') {
      const bes = M.findBreakevens(state.legs, params, minS, maxS);
      bes.forEach((be) => {
        const bx = xToPx(be);
        const by = zeroPx;
        ctx.save();
        ctx.translate(bx, by);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = theme.beColor;
        ctx.fillRect(-4.5, -4.5, 9, 9);
        ctx.strokeStyle = theme.bg;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(-4.5, -4.5, 9, 9);
        ctx.restore();
      });
    }

    // 9. Current Stock Price vertical line & glowing dot
    const spotPx = xToPx(state.S);
    const evSpot = M.evaluatePosition(state.legs, params);
    const spotVal = (state.payoffMode === 'pnl' ? evSpot.pnl : evSpot.value) * mult;
    const spotPy = yToPx(spotVal);

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(spotPx, pad.top);
    ctx.lineTo(spotPx, pad.top + plotH);
    ctx.strokeStyle = theme.spotLine;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.25;
    ctx.stroke();
    ctx.restore();

    // Glowing anchor dot
    const dotColor =
      state.payoffMode === 'pnl'
        ? spotVal >= 0
          ? theme.profit
          : theme.loss
        : theme.valueLine;
    ctx.save();
    ctx.beginPath();
    ctx.arc(spotPx, spotPy, 9, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.globalAlpha = 0.24;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(spotPx, spotPy, 5, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    ctx.restore(); // end clip

    // 10. Top labels for strikes & current spot (with collision avoidance for close multi-leg strikes)
    const sortedStrikes = [...uniqueStrikes].sort((a, b) => a - b);
    const strikeLabelXs = [];
    const minPillGap = 54;
    sortedStrikes.forEach((k) => {
      let px = xToPx(k);
      if (px <= pad.left + 12 || px >= pad.left + plotW - 12) return;
      if (strikeLabelXs.length > 0) {
        const prev = strikeLabelXs[strikeLabelXs.length - 1];
        if (px - prev < minPillGap) {
          px = prev + minPillGap;
        }
      }
      px = Math.min(pad.left + plotW - 26, Math.max(pad.left + 26, px));
      strikeLabelXs.push(px);
      drawPill(ctx, 'K $' + k, px, pad.top - 12, theme.strikeBg, theme.strikeText, theme.strikeLine);
    });

    if (spotPx >= pad.left && spotPx <= pad.left + plotW) {
      drawPill(
        ctx,
        'S $' + state.S.toFixed(2),
        Math.min(pad.left + plotW - 36, Math.max(pad.left + 36, spotPx)),
        pad.top + 12,
        theme.tooltipBg,
        theme.textStrong,
        theme.tooltipBorder
      );
    }

    // 11. Hover Crosshair & Glass Tooltip
    if (hoverX != null && hoverX >= pad.left && hoverX <= pad.left + plotW) {
      const hs = pxToX(hoverX);
      const evH = M.evaluatePosition(state.legs, { ...params, S: hs });
      const evHExp = M.evaluatePosition(state.legs, { ...params, S: hs, T: 0 });
      const hVal = (state.payoffMode === 'pnl' ? evH.pnl : evH.value) * mult;
      const hExpVal = (state.payoffMode === 'pnl' ? evHExp.pnl : evHExp.value) * mult;
      const hpy = yToPx(hVal);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(hoverX, pad.top);
      ctx.lineTo(hoverX, pad.top + plotH);
      ctx.strokeStyle = theme.crosshair;
      ctx.lineWidth = 1;
      ctx.stroke();

      if (hpy >= pad.top && hpy <= pad.top + plotH) {
        ctx.beginPath();
        ctx.arc(hoverX, hpy, 4, 0, Math.PI * 2);
        ctx.fillStyle = theme.textStrong;
        ctx.fill();
      }

      // Draw floating tooltip box
      const boxW = 196;
      const boxH = 122;
      let bx = hoverX + 14;
      if (bx + boxW > pad.left + plotW) bx = hoverX - boxW - 14;
      let by = pad.top + 14;

      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 8);
      ctx.fillStyle = theme.tooltipBg;
      ctx.fill();
      ctx.strokeStyle = theme.tooltipBorder;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.font = '600 11.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = theme.textStrong;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('Stock: $' + hs.toFixed(2), bx + 11, by + 10);

      const rows = [
        [
          state.payoffMode === 'pnl' ? 'Live P&L' : 'Live Value',
          state.payoffMode === 'pnl' ? fmtSignedCurrency(hVal) : fmtCurrency(hVal),
          state.payoffMode === 'pnl' ? (hVal >= 0 ? theme.profit : theme.loss) : theme.valueLine,
        ],
        [
          'At Expiry',
          state.payoffMode === 'pnl' ? fmtSignedCurrency(hExpVal) : fmtCurrency(hExpVal),
          theme.text,
        ],
        ['Delta (Δ)', (evH.delta >= 0 ? '+' : '') + evH.delta.toFixed(3), theme.greeks.delta.stroke],
        ['Gamma (Γ)', evH.gamma.toFixed(4), theme.greeks.gamma.stroke],
        ['Theta (Θ/d)', fmtSignedCurrency(evH.theta * mult), theme.greeks.theta.stroke],
        ['Vega (V/1%)', fmtSignedCurrency(evH.vega * mult), theme.greeks.vega.stroke],
      ];

      ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
      rows.forEach((r, idx) => {
        const ry = by + 30 + idx * 14.5;
        ctx.fillStyle = theme.textMuted;
        ctx.textAlign = 'left';
        ctx.fillText(r[0], bx + 11, ry);
        ctx.fillStyle = r[2];
        ctx.textAlign = 'right';
        ctx.fillText(r[1], bx + boxW - 11, ry);
      });

      ctx.restore();
    }

    return { pad, plotW, plotH, minS, maxS };
  }

  /**
   * 2. GREEK CURVE CHART (Single Greek OR 2x2 All-Greeks Grid)
   */
  function drawSingleGreekPanel(ctx, box, greekKey, state, hoverS, showComparison) {
    const theme = getTheme(state.theme);
    const M = global.OptViz.Math;
    const mult = state.perContract ? 100 : 1;
    const isDollarGreek = greekKey === 'theta' || greekKey === 'vega' || greekKey === 'rho';
    const scale = isDollarGreek ? mult : 1;

    const pad = { top: 24, right: 16, bottom: 26, left: 56 };
    const x0 = box.x + pad.left;
    const y0 = box.y + pad.top;
    const plotW = Math.max(10, box.w - pad.left - pad.right);
    const plotH = Math.max(10, box.h - pad.top - pad.bottom);

    const { minS, maxS } = computeSpotRange(state);
    const params = {
      S: state.S,
      T: state.dte / 365,
      sigma: M.effectiveSigma(state.iv, state.dte, state.event),
      r: state.r / 100,
      q: state.q / 100,
    };

    // Comparison T (e.g. near expiry 3 DTE, or 45 DTE if already near expiry)
    const compDte = state.dte > 8 ? 3 : 45;
    const compParams = {
      ...params,
      T: compDte / 365,
      sigma: M.effectiveSigma(state.iv, compDte, state.event),
    };

    const samples = 160;
    const xs = new Float64Array(samples + 1);
    const ys = new Float64Array(samples + 1);
    const yComp = showComparison ? new Float64Array(samples + 1) : null;

    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i <= samples; i++) {
      const s = minS + ((maxS - minS) * i) / samples;
      xs[i] = s;
      const ev = M.evaluatePosition(state.legs, { ...params, S: s });
      const val = ev[greekKey] * scale;
      ys[i] = val;
      if (val < minY) minY = val;
      if (val > maxY) maxY = val;

      if (yComp) {
        const evC = M.evaluatePosition(state.legs, { ...compParams, S: s });
        const valC = evC[greekKey] * scale;
        yComp[i] = valC;
        if (valC < minY) minY = valC;
        if (valC > maxY) maxY = valC;
      }
    }

    if (greekKey === 'delta') {
      minY = Math.min(minY, 0);
      maxY = Math.max(maxY, 0);
    } else {
      minY = Math.min(minY, 0);
      maxY = Math.max(maxY, 0);
    }
    const span = Math.max(1e-4, maxY - minY);
    minY -= span * 0.1;
    maxY += span * 0.14;

    const xToPx = (s) => x0 + ((s - minS) / (maxS - minS)) * plotW;
    const yToPx = (y) => y0 + (1 - (y - minY) / (maxY - minY)) * plotH;

    // Title label
    const LABELS = {
      delta: 'Delta (Δ) — $/move',
      gamma: 'Gamma (Γ) — Δ acceleration',
      theta: 'Theta (Θ) — daily decay',
      vega: 'Vega (V) — per +1% IV',
      rho: 'Rho (ρ) — per +1% rate',
    };
    const palette = theme.greeks[greekKey];

    ctx.font = '600 11px Inter, system-ui, sans-serif';
    ctx.fillStyle = palette.stroke;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(LABELS[greekKey], x0, box.y + 6);

    if (showComparison) {
      ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText('--- @ ' + compDte + ' DTE', x0 + plotW, box.y + 7);
    }

    // Grid
    const yTicks = niceTicks(minY, maxY, 4);
    const xTicks = niceTicks(minS, maxS, 5);
    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';

    yTicks.forEach((yv) => {
      const py = yToPx(yv);
      if (py < y0 - 1 || py > y0 + plotH + 1) return;
      ctx.beginPath();
      ctx.moveTo(x0, py);
      ctx.lineTo(x0 + plotW, py);
      const isZero = Math.abs(yv) < 1e-6;
      ctx.strokeStyle = isZero ? theme.gridStrong : theme.grid;
      ctx.lineWidth = isZero ? 1.1 : 1;
      ctx.stroke();

      ctx.fillStyle = theme.text;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      let lbl;
      if (isDollarGreek) lbl = fmtCurrency(yv, true);
      else if (greekKey === 'gamma') lbl = yv.toFixed(3);
      else lbl = yv.toFixed(2);
      ctx.fillText(lbl, x0 - 7, py);
    });

    xTicks.forEach((xv) => {
      const px = xToPx(xv);
      if (px < x0 - 1 || px > x0 + plotW + 1) return;
      ctx.beginPath();
      ctx.moveTo(px, y0);
      ctx.lineTo(px, y0 + plotH);
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = theme.textMuted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('$' + Math.round(xv), px, y0 + plotH + 6);
    });

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, plotW, plotH);
    ctx.clip();

    // Strike lines
    const uniqueStrikes = Array.from(
      new Set(state.legs.filter((l) => l.type !== 'stock').map((l) => l.strike))
    );
    uniqueStrikes.forEach((k) => {
      const px = xToPx(k);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(px, y0);
      ctx.lineTo(px, y0 + plotH);
      ctx.strokeStyle = theme.strikeLine;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    });

    // Area fill under Greek curve to zero line
    const zeroPy = Math.min(y0 + plotH, Math.max(y0, yToPx(0)));
    ctx.beginPath();
    ctx.moveTo(xToPx(xs[0]), zeroPy);
    for (let i = 0; i <= samples; i++) {
      ctx.lineTo(xToPx(xs[i]), yToPx(ys[i]));
    }
    ctx.lineTo(xToPx(xs[samples]), zeroPy);
    ctx.closePath();
    ctx.fillStyle = palette.fill;
    ctx.fill();

    // Comparison ghost curve
    if (yComp) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const px = xToPx(xs[i]);
        const py = yToPx(yComp[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = palette.stroke;
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // Main Greek curve
    ctx.beginPath();
    for (let i = 0; i <= samples; i++) {
      const px = xToPx(xs[i]);
      const py = yToPx(ys[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = 2.3;
    ctx.stroke();

    // Current spot marker
    const spotPx = xToPx(state.S);
    const evSpot = M.evaluatePosition(state.legs, params);
    const spotVal = evSpot[greekKey] * scale;
    const spotPy = yToPx(spotVal);

    ctx.save();
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(spotPx, y0);
    ctx.lineTo(spotPx, y0 + plotH);
    ctx.strokeStyle = theme.spotLine;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(spotPx, spotPy, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = palette.stroke;
    ctx.fill();
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Synchronized hover indicator
    if (hoverS != null && hoverS >= minS && hoverS <= maxS) {
      const hx = xToPx(hoverS);
      const evH = M.evaluatePosition(state.legs, { ...params, S: hoverS });
      const hVal = evH[greekKey] * scale;
      const hy = yToPx(hVal);

      ctx.beginPath();
      ctx.moveTo(hx, y0);
      ctx.lineTo(hx, y0 + plotH);
      ctx.strokeStyle = theme.crosshair;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = theme.textStrong;
      ctx.fill();

      const pillText = fmtGreekNum(greekKey, evH[greekKey], mult) + ' @ $' + hoverS.toFixed(1);
      const pillX = Math.min(x0 + plotW - 58, Math.max(x0 + 58, hx));
      drawPill(ctx, pillText, pillX, y0 + 13, theme.tooltipBg, palette.stroke, theme.tooltipBorder);
    }

    ctx.restore();

    return { x0, y0, plotW, plotH, minS, maxS };
  }

  function renderGreekChart(canvas, state, hoverPos) {
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);

    if (state.activeGreek === 'all') {
      const keys = ['delta', 'gamma', 'theta', 'vega'];
      const halfW = w / 2;
      const halfH = h / 2;
      const { minS, maxS } = computeSpotRange(state);

      // Map hoverPos inside whichever quadrant the cursor is over into stock price hoverS
      let hoverS = null;
      if (hoverPos) {
        const col = hoverPos.x >= halfW ? 1 : 0;
        const localX = hoverPos.x - col * halfW;
        const padLeft = 56;
        const padRight = 16;
        const pw = Math.max(10, halfW - padLeft - padRight);
        if (localX >= padLeft && localX <= padLeft + pw) {
          hoverS = minS + ((localX - padLeft) / pw) * (maxS - minS);
        }
      }

      keys.forEach((key, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        drawSingleGreekPanel(
          ctx,
          { x: col * halfW, y: row * halfH, w: halfW, h: halfH },
          key,
          state,
          hoverS,
          false
        );
      });
      return { mode: 'all', halfW, minS, maxS };
    } else {
      const { minS, maxS } = computeSpotRange(state);
      let hoverS = null;
      const padLeft = 56;
      const padRight = 16;
      const pw = Math.max(10, w - padLeft - padRight);
      if (hoverPos && hoverPos.x >= padLeft && hoverPos.x <= padLeft + pw) {
        hoverS = minS + ((hoverPos.x - padLeft) / pw) * (maxS - minS);
      }
      return drawSingleGreekPanel(
        ctx,
        { x: 0, y: 0, w, h },
        state.activeGreek,
        state,
        hoverS,
        true
      );
    }
  }

  /**
   * 3. LAB CHART: Time Decay (DTE -> 0, with optional Event Cliff + Smooth BS Comparison + Eff IV overlay)
   *    OR IV Sensitivity (5% -> 120%)
   */
  function renderLabLineChart(canvas, state, hoverX) {
    const { ctx, w, h } = setupCanvas(canvas);
    const theme = getTheme(state.theme);
    const M = global.OptViz.Math;
    const mult = state.perContract ? 100 : 1;

    const isTime = state.activeLab === 'time';
    const hasEvent = isTime && state.event && state.event.enabled;

    const pad = { top: 28, right: hasEvent ? 46 : 24, bottom: 34, left: 66 };
    const plotW = Math.max(10, w - pad.left - pad.right);
    const plotH = Math.max(10, h - pad.top - pad.bottom);

    ctx.clearRect(0, 0, w, h);

    const maxDte = Math.max(60, state.dte, state.entry.dte, hasEvent ? state.event.dte + 10 : 0);
    const minIv = 5;
    const maxIv = Math.max(120, Math.ceil((state.iv + 20) / 10) * 10);

    // Build X sample points (include exact pre/post event points for razor-sharp vertical cliff!)
    const xsList = [];
    const baseSamples = 160;
    for (let i = 0; i <= baseSamples; i++) {
      const frac = i / baseSamples;
      if (isTime) xsList.push(maxDte * (1 - frac));
      else xsList.push(minIv + (maxIv - minIv) * frac);
    }
    if (hasEvent && state.event.dte > 0 && state.event.dte < maxDte) {
      xsList.push(state.event.dte + 0.001);
      xsList.push(state.event.dte);
      xsList.push(state.event.dte - 0.001);
      // Sort descending for time (left = maxDte, right = 0)
      xsList.sort((a, b) => b - a);
    }

    const n = xsList.length;
    const xs = new Float64Array(xsList);
    const yPnl = new Float64Array(n);
    const ySmoothBs = hasEvent ? new Float64Array(n) : null;
    const yEffIv = hasEvent ? new Float64Array(n) : null;

    // Constant-IV reference for smooth BS comparison: uses the headline IV at entry.dte
    const smoothRefSigma = hasEvent
      ? M.effectiveSigma(state.iv, Math.max(state.entry.dte, state.event.dte), state.event)
      : state.iv / 100;

    let minY = Infinity;
    let maxY = -Infinity;
    let minEffIv = Infinity;
    let maxEffIv = -Infinity;

    for (let i = 0; i < n; i++) {
      const xVal = xs[i];
      const dte = isTime ? xVal : state.dte;
      const sigma = isTime
        ? M.effectiveSigma(state.iv, dte, state.event)
        : xVal / 100;

      const ev = M.evaluatePosition(state.legs, {
        S: state.S,
        T: dte / 365,
        sigma,
        r: state.r / 100,
        q: state.q / 100,
      });

      yPnl[i] = ev.pnl * mult;
      minY = Math.min(minY, yPnl[i]);
      maxY = Math.max(maxY, yPnl[i]);

      if (hasEvent) {
        const evBs = M.evaluatePosition(state.legs, {
          S: state.S,
          T: dte / 365,
          sigma: smoothRefSigma,
          r: state.r / 100,
          q: state.q / 100,
        });
        ySmoothBs[i] = evBs.pnl * mult;
        minY = Math.min(minY, ySmoothBs[i]);
        maxY = Math.max(maxY, ySmoothBs[i]);

        const ivPct = sigma * 100;
        yEffIv[i] = ivPct;
        if (dte > 0) {
          minEffIv = Math.min(minEffIv, ivPct);
          maxEffIv = Math.max(maxEffIv, ivPct);
        }
      }
    }

    minY = Math.min(minY, -0.5 * mult);
    maxY = Math.max(maxY, 0.5 * mult);
    const span = Math.max(1e-3, maxY - minY);
    minY -= span * 0.14;
    maxY += span * 0.18;

    if (hasEvent) {
      minEffIv = Math.max(0, Math.floor((Math.min(minEffIv, state.iv) - 5) / 5) * 5);
      maxEffIv = Math.ceil((Math.max(maxEffIv, state.iv + 10) + 5) / 5) * 5;
    }

    const xToPx = (val) => {
      if (isTime) {
        return pad.left + ((maxDte - val) / maxDte) * plotW;
      }
      return pad.left + ((val - minIv) / (maxIv - minIv)) * plotW;
    };
    const pxToX = (px) => {
      const frac = Math.min(1, Math.max(0, (px - pad.left) / plotW));
      if (isTime) return maxDte * (1 - frac);
      return minIv + (maxIv - minIv) * frac;
    };
    const yToPx = (y) => pad.top + (1 - (y - minY) / (maxY - minY)) * plotH;
    const ivToPx = (ivPct) =>
      pad.top + (1 - (ivPct - minEffIv) / Math.max(1, maxEffIv - minEffIv)) * plotH;

    // Grid
    const yTicks = niceTicks(minY, maxY, 5);
    const xTicks = isTime ? niceTicks(0, maxDte, 6) : niceTicks(minIv, maxIv, 6);

    ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
    yTicks.forEach((yv) => {
      const py = yToPx(yv);
      if (py < pad.top - 1 || py > pad.top + plotH + 1) return;
      ctx.beginPath();
      ctx.moveTo(pad.left, py);
      ctx.lineTo(pad.left + plotW, py);
      const isZero = Math.abs(yv) < 1e-6;
      ctx.strokeStyle = isZero ? theme.gridStrong : theme.grid;
      ctx.lineWidth = isZero ? 1.2 : 1;
      ctx.stroke();

      ctx.fillStyle = isZero ? theme.textStrong : theme.text;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(fmtCurrency(yv, true), pad.left - 8, py);
    });

    // Right Y-axis ticks for Effective IV % when Event Mode is ON
    if (hasEvent) {
      const ivTicks = niceTicks(minEffIv, maxEffIv, 4);
      ivTicks.forEach((ivv) => {
        const py = ivToPx(ivv);
        if (py < pad.top + 4 || py > pad.top + plotH - 4) return;
        ctx.fillStyle = theme.greeks.vega.stroke;
        ctx.globalAlpha = 0.85;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(Math.round(ivv) + '%', pad.left + plotW + 6, py);
        ctx.globalAlpha = 1;
      });
    }

    xTicks.forEach((xv) => {
      const px = xToPx(xv);
      if (px < pad.left - 1 || px > pad.left + plotW + 1) return;
      ctx.beginPath();
      ctx.moveTo(px, pad.top);
      ctx.lineTo(px, pad.top + plotH);
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = theme.text;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(isTime ? Math.round(xv) + 'd' : Math.round(xv) + '%', px, pad.top + plotH + 8);
    });

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, plotH);
    ctx.clip();

    const zeroPx = yToPx(0);

    // Profit / Loss fill
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, Math.max(0, zeroPx - pad.top));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(xToPx(xs[0]), zeroPx);
    for (let i = 0; i < n; i++) ctx.lineTo(xToPx(xs[i]), yToPx(yPnl[i]));
    ctx.lineTo(xToPx(xs[n - 1]), zeroPx);
    ctx.closePath();
    ctx.fillStyle = theme.profitFill;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, zeroPx, plotW, Math.max(0, pad.top + plotH - zeroPx));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(xToPx(xs[0]), zeroPx);
    for (let i = 0; i < n; i++) ctx.lineTo(xToPx(xs[i]), yToPx(yPnl[i]));
    ctx.lineTo(xToPx(xs[n - 1]), zeroPx);
    ctx.closePath();
    ctx.fillStyle = theme.lossFill;
    ctx.fill();
    ctx.restore();

    // Event vertical highlight & dashed Smooth BS + dotted Effective IV overlay
    if (hasEvent) {
      const evPx = xToPx(state.event.dte);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(evPx, pad.top);
      ctx.lineTo(evPx, pad.top + plotH);
      ctx.strokeStyle = theme.strikeText;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();

      // Dotted violet Effective IV % curve (shows IV creeping UP before event & crashing after!)
      ctx.save();
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < n; i++) {
        if (xs[i] <= 0.01) continue;
        const px = xToPx(xs[i]);
        const py = ivToPx(yEffIv[i]);
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else {
          ctx.lineTo(px, py);
        }
      }
      ctx.strokeStyle = theme.greeks.vega.stroke;
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 1.7;
      ctx.stroke();
      ctx.restore();

      // Dashed Smooth Constant-IV Black-Scholes comparison curve
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const px = xToPx(xs[i]);
        const py = yToPx(ySmoothBs[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = theme.expiry;
      ctx.lineWidth = 1.8;
      ctx.stroke();
      ctx.restore();
    }

    // Main P&L line (Event-adjusted step cliff when Event Mode is ON!)
    const lineColor = isTime ? theme.greeks.theta.stroke : theme.greeks.vega.stroke;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const px = xToPx(xs[i]);
      const py = yToPx(yPnl[i]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2.6;
    ctx.stroke();

    // Entry marker vertical line
    const entryXVal = isTime ? state.entry.dte : state.entry.iv;
    const entryPx = xToPx(entryXVal);
    if (entryPx >= pad.left && entryPx <= pad.left + plotW) {
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(entryPx, pad.top);
      ctx.lineTo(entryPx, pad.top + plotH);
      ctx.strokeStyle = theme.textMuted;
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.restore();
    }

    // Current marker
    const curXVal = isTime ? state.dte : state.iv;
    const curPx = xToPx(curXVal);
    const curSigma = M.effectiveSigma(state.iv, state.dte, state.event);
    const evCur = M.evaluatePosition(state.legs, {
      S: state.S,
      T: state.dte / 365,
      sigma: curSigma,
      r: state.r / 100,
      q: state.q / 100,
    });
    const curPy = yToPx(evCur.pnl * mult);

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(curPx, pad.top);
    ctx.lineTo(curPx, pad.top + plotH);
    ctx.strokeStyle = theme.spotLine;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(curPx, curPy, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.restore(); // end clip

    // Event Pill Badge on top edge
    if (hasEvent) {
      const evPx = xToPx(state.event.dte);
      if (evPx >= pad.left + 12 && evPx <= pad.left + plotW - 12) {
        drawPill(
          ctx,
          `⚡ Event ${state.event.dte}d (±${state.event.movePct}%)`,
          Math.min(pad.left + plotW - 64, Math.max(pad.left + 64, evPx)),
          pad.top - 12,
          theme.strikeBg,
          theme.strikeText,
          theme.strikeLine
        );
      }
    }

    // Current marker pill (shift down slightly if near Event pill to avoid overlap)
    const curLabel = isTime
      ? 'Now: ' + Math.round(state.dte) + 'd' + (hasEvent ? ` (${(curSigma * 100).toFixed(0)}% IV)` : '')
      : 'Now: ' + state.iv.toFixed(0) + '% IV';
    const curPillY =
      hasEvent && Math.abs(xToPx(state.event.dte) - curPx) < 125 ? pad.top + 13 : pad.top - 12;
    drawPill(
      ctx,
      curLabel,
      Math.min(pad.left + plotW - 62, Math.max(pad.left + 62, curPx)),
      curPillY,
      theme.tooltipBg,
      lineColor,
      theme.tooltipBorder
    );

    // Axis title / legend hint (placed cleanly in top-left header strip so pills never overlap it)
    ctx.font = '500 10px Inter, system-ui, sans-serif';
    ctx.fillStyle = theme.textMuted;
    if (hasEvent) {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('— Event Cliff   --- Smooth BS   ··· Eff IV%', pad.left, pad.top - 12);
    } else {
      ctx.textAlign = 'right';
      ctx.textBaseline = 'top';
      ctx.fillText(
        isTime ? 'Time passing → Expiry (drag to scrub DTE)' : 'Implied Volatility % (drag to scrub IV)',
        pad.left + plotW,
        pad.top + 5
      );
    }

    // Hover crosshair
    if (hoverX != null && hoverX >= pad.left && hoverX <= pad.left + plotW) {
      const hv = pxToX(hoverX);
      const hDte = isTime ? hv : state.dte;
      const hSigma = isTime ? M.effectiveSigma(state.iv, hDte, state.event) : hv / 100;
      const evH = M.evaluatePosition(state.legs, {
        S: state.S,
        T: hDte / 365,
        sigma: hSigma,
        r: state.r / 100,
        q: state.q / 100,
      });
      const hPnl = evH.pnl * mult;
      const hVal = evH.value * mult;
      const hpy = yToPx(hPnl);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(hoverX, pad.top);
      ctx.lineTo(hoverX, pad.top + plotH);
      ctx.strokeStyle = theme.crosshair;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(hoverX, hpy, 4, 0, Math.PI * 2);
      ctx.fillStyle = theme.textStrong;
      ctx.fill();

      const lbl = hasEvent
        ? `${Math.round(hv)}d | P&L ${fmtSignedCurrency(hPnl)} | Eff IV ${(hSigma * 100).toFixed(1)}%`
        : (isTime ? Math.round(hv) + ' DTE' : hv.toFixed(1) + '% IV') +
          '  |  P&L ' +
          fmtSignedCurrency(hPnl) +
          '  |  Val ' +
          fmtCurrency(hVal);
      const pillX = Math.min(pad.left + plotW - 122, Math.max(pad.left + 122, hoverX));
      drawPill(ctx, lbl, pillX, pad.top + 28, theme.tooltipBg, theme.textStrong, theme.tooltipBorder);
      ctx.restore();
    }

    return { pad, plotW, plotH, isTime, maxDte, minIv, maxIv };
  }

  /**
   * 4. 2D P&L MATRIX HEATMAP (Stock Price x Time OR Stock Price x IV)
   */
  function renderHeatmapHTML(container, state) {
    const M = global.OptViz.Math;
    const mult = state.perContract ? 100 : 1;
    const isTime = state.activeLab === 'heatmap_time';

    const { minS, maxS } = computeSpotRange(state);
    const numRows = 11;
    const numCols = 9;

    // Build rows (highest stock price at top)
    const prices = [];
    for (let r = 0; r < numRows; r++) {
      const s = maxS - ((maxS - minS) * r) / (numRows - 1);
      prices.push(s);
    }

    // Build columns
    const cols = [];
    if (isTime) {
      const startDte = Math.max(state.dte, state.entry.dte, 14);
      for (let c = 0; c < numCols; c++) {
        const dte = Math.round(startDte * (1 - c / (numCols - 1)));
        cols.push(dte);
      }
    } else {
      const minIv = Math.max(10, Math.round((state.iv - 30) / 5) * 5);
      const maxIv = Math.max(minIv + 40, Math.round((state.iv + 30) / 5) * 5);
      for (let c = 0; c < numCols; c++) {
        const iv = Math.round(minIv + ((maxIv - minIv) * c) / (numCols - 1));
        cols.push(iv);
      }
    }

    // Find closest row & col to current state
    let closestRow = 0;
    let minRowDist = Infinity;
    prices.forEach((p, idx) => {
      const d = Math.abs(p - state.S);
      if (d < minRowDist) {
        minRowDist = d;
        closestRow = idx;
      }
    });

    let closestCol = 0;
    let minColDist = Infinity;
    const curColTarget = isTime ? state.dte : state.iv;
    cols.forEach((v, idx) => {
      const d = Math.abs(v - curColTarget);
      if (d < minColDist) {
        minColDist = d;
        closestCol = idx;
      }
    });

    // Compute matrix & max magnitude for color normalization
    const grid = [];
    let maxAbs = 1;
    for (let r = 0; r < numRows; r++) {
      const row = [];
      for (let c = 0; c < numCols; c++) {
        const cellDte = isTime ? cols[c] : state.dte;
        const cellSigma = isTime
          ? M.effectiveSigma(state.iv, cellDte, state.event)
          : M.effectiveSigma(cols[c], state.dte, state.event);
        const ev = M.evaluatePosition(state.legs, {
          S: prices[r],
          T: cellDte / 365,
          sigma: cellSigma,
          r: state.r / 100,
          q: state.q / 100,
        });
        const pnl = ev.pnl * mult;
        if (Math.abs(pnl) > maxAbs) maxAbs = Math.abs(pnl);
        row.push({ pnl, delta: ev.delta, theta: ev.theta * mult });
      }
      grid.push(row);
    }

    const isDark = state.theme === 'dark';

    let html = '<table class="heatmap-table"><thead><tr>';
    html += `<th class="hm-corner">Price \\ ${isTime ? 'DTE' : 'IV'}</th>`;
    cols.forEach((v, cIdx) => {
      const activeCls = cIdx === closestCol ? ' hm-axis-active' : '';
      html += `<th class="${activeCls}">${isTime ? v + 'd' : v + '%'}</th>`;
    });
    html += '</tr></thead><tbody>';

    for (let r = 0; r < numRows; r++) {
      const rowActiveCls = r === closestRow ? ' hm-axis-active' : '';
      html += `<tr><th class="hm-row-hdr${rowActiveCls}">$${prices[r].toFixed(1)}</th>`;
      for (let c = 0; c < numCols; c++) {
        const cell = grid[r][c];
        const intensity = Math.min(1, Math.pow(Math.abs(cell.pnl) / maxAbs, 0.72));
        let bg;
        if (cell.pnl >= 0) {
          const alpha = (isDark ? 0.1 + 0.55 * intensity : 0.08 + 0.45 * intensity).toFixed(2);
          bg = `rgba(16, 185, 129, ${alpha})`;
        } else {
          const alpha = (isDark ? 0.1 + 0.55 * intensity : 0.08 + 0.45 * intensity).toFixed(2);
          bg = `rgba(244, 63, 94, ${alpha})`;
        }
        const isCurrent = r === closestRow && c === closestCol;
        const activeCell = isCurrent ? ' hm-current' : '';
        const title = `Stock $${prices[r].toFixed(2)} | ${
          isTime ? cols[c] + ' DTE' : cols[c] + '% IV'
        } → P&L ${fmtSignedCurrency(cell.pnl)} (Δ ${cell.delta.toFixed(2)})`;
        const shortVal =
          (cell.pnl > 0.004 ? '+' : cell.pnl < -0.004 ? '-' : '') +
          (Math.abs(cell.pnl) >= 1000
            ? '$' + (Math.abs(cell.pnl) / 1000).toFixed(1) + 'k'
            : Math.abs(cell.pnl) >= 100
              ? '$' + Math.round(Math.abs(cell.pnl))
              : '$' + Math.abs(cell.pnl).toFixed(1));
        html += `<td class="hm-cell${activeCell}" style="background:${bg}" title="${title}" data-s="${prices[r].toFixed(2)}" data-col="${cols[c]}">${shortVal}</td>`;
      }
      html += '</tr>';
    }

    html += '</tbody></table>';
    container.innerHTML = html;
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Charts = {
    renderPayoffChart,
    renderGreekChart,
    renderLabLineChart,
    renderHeatmapHTML,
    computeSpotRange,
    fmtCurrency,
    fmtSignedCurrency,
  };
})(window);
