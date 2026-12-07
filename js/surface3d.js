/**
 * OptViz Interactive 3D Options & Greeks Surface Renderer (Pure High-DPI Canvas)
 * Renders Stock Price (X) x [Time DTE or IV %] (Y) -> [P&L | Value | Delta | Gamma | Theta | Vega] (Z)
 * Features:
 *  - Perspective camera with mouse drag orbit (yaw/pitch), wheel zoom, camera presets, and auto-spin
 *  - Directional normal-shaded surface mesh with painter's algorithm depth sorting
 *  - Semantic color ramps per metric + translucent $0 breakeven plane in P&L mode
 *  - Razor-sharp 3D Event Waterfall Cliff when Event / Earnings Mode is active
 *  - Glowing 3D beacon pin tracking your exact live (S, DTE/IV, Z) position as sliders move
 *  - Interactive hover readout for any point on the 3D surface
 */
(function (global) {
  'use strict';

  const camera = {
    yaw: 0.58, // radians — puts Stock Price along front-left edge and Time along front-right edge
    pitch: 0.52, // radians
    zoom: 1.0,
    autoSpin: false,
  };

  let lastProjectedQuads = [];
  let hoveredQuad = null;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function lerpRgb(c1, c2, t) {
    const k = clamp(t, 0, 1);
    return [
      Math.round(lerp(c1[0], c2[0], k)),
      Math.round(lerp(c1[1], c2[1], k)),
      Math.round(lerp(c1[2], c2[2], k)),
    ];
  }

  function shadeColor(rgb, lightFactor, isDark) {
    const ambient = isDark ? 0.52 : 0.62;
    const gain = ambient + (1 - ambient) * clamp(lightFactor, 0, 1);
    const r = clamp(Math.round(rgb[0] * gain), 0, 255);
    const g = clamp(Math.round(rgb[1] * gain), 0, 255);
    const b = clamp(Math.round(rgb[2] * gain), 0, 255);
    return `rgb(${r},${g},${b})`;
  }

  function colorForMetric(metric, val, minZ, maxZ, isDark) {
    if (metric === 'pnl') {
      const maxAbs = Math.max(Math.abs(minZ), Math.abs(maxZ), 1e-4);
      const t = clamp(val / maxAbs, -1, 1);
      const mid = isDark ? [44, 58, 82] : [203, 213, 225];
      if (t >= 0) {
        const hi = [16, 185, 129]; // emerald
        const bright = [52, 232, 168];
        return t < 0.65
          ? lerpRgb(mid, hi, t / 0.65)
          : lerpRgb(hi, bright, (t - 0.65) / 0.35);
      } else {
        const lo = [244, 63, 94]; // rose
        const deep = [190, 24, 62];
        const a = -t;
        return a < 0.65
          ? lerpRgb(mid, lo, a / 0.65)
          : lerpRgb(lo, deep, (a - 0.65) / 0.35);
      }
    }

    const span = Math.max(1e-6, maxZ - minZ);
    const u = clamp((val - minZ) / span, 0, 1);

    if (metric === 'value') {
      const c0 = isDark ? [30, 41, 74] : [191, 219, 254];
      const c1 = [56, 189, 248];
      const c2 = [52, 211, 153];
      return u < 0.55 ? lerpRgb(c0, c1, u / 0.55) : lerpRgb(c1, c2, (u - 0.55) / 0.45);
    }
    if (metric === 'delta') {
      const neg = [244, 63, 94];
      const zero = isDark ? [67, 56, 130] : [165, 180, 252];
      const pos = [56, 189, 248];
      const t = clamp(val, -1, 1);
      return t >= 0 ? lerpRgb(zero, pos, t) : lerpRgb(zero, neg, -t);
    }
    if (metric === 'gamma') {
      const c0 = isDark ? [24, 34, 58] : [226, 232, 240];
      const c1 = [245, 158, 11];
      const c2 = [254, 240, 138];
      return u < 0.6 ? lerpRgb(c0, c1, u / 0.6) : lerpRgb(c1, c2, (u - 0.6) / 0.4);
    }
    if (metric === 'theta') {
      // Deepest negative decay glows vivid coral/rose
      const c0 = [244, 63, 94];
      const c1 = [251, 113, 133];
      const c2 = isDark ? [30, 44, 68] : [203, 213, 225];
      return u < 0.45 ? lerpRgb(c0, c1, u / 0.45) : lerpRgb(c1, c2, (u - 0.45) / 0.55);
    }
    // vega
    const c0 = isDark ? [28, 33, 66] : [224, 231, 255];
    const c1 = [139, 92, 246];
    const c2 = [196, 181, 253];
    return u < 0.6 ? lerpRgb(c0, c1, u / 0.6) : lerpRgb(c1, c2, (u - 0.6) / 0.4);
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

  /**
   * Project 3D point (x, y, z) in normalized world space [-1..1, -1..1, -0.6..0.7]
   * into 2D screen coordinates + camera depth.
   */
  function makeProjector(w, h) {
    const cosY = Math.cos(camera.yaw);
    const sinY = Math.sin(camera.yaw);
    const cosP = Math.cos(camera.pitch);
    const sinP = Math.sin(camera.pitch);

    const scale = Math.min(w * 0.38, h * 0.64) * camera.zoom;
    const dist = 3.65;
    const cx = w * 0.5;
    const cy = h * 0.56;

    return function project(x, y, z) {
      // Rotate around vertical Z axis (yaw)
      const rx = x * cosY - y * sinY;
      const ry = x * sinY + y * cosY;
      const rz = z;

      // Tilt (pitch) around X axis
      const py = ry * cosP - rz * sinP;
      const pz = ry * sinP + rz * cosP;

      const persp = dist / (dist + py);
      return {
        sx: cx + rx * scale * persp,
        sy: cy - pz * scale * persp,
        depth: py,
      };
    };
  }

  function formatZVal(metric, val, mult) {
    const C = global.OptViz.Charts;
    if (metric === 'pnl') return C.fmtSignedCurrency(val);
    if (metric === 'value') return C.fmtCurrency(val);
    if (metric === 'delta') return (val >= 0 ? '+' : '') + val.toFixed(3);
    if (metric === 'gamma') return val.toFixed(4);
    if (metric === 'theta') return C.fmtSignedCurrency(val) + '/d';
    if (metric === 'vega') return C.fmtSignedCurrency(val) + '/1%';
    return val.toFixed(2);
  }

  function render3DSurface(canvas, state) {
    if (!canvas) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const M = global.OptViz.Math;
    const C = global.OptViz.Charts;
    const isDark = state.theme === 'dark';
    const mult = state.perContract ? 100 : 1;

    const metric = state.surfaceMetric || 'pnl'; // 'pnl'|'value'|'delta'|'gamma'|'theta'|'vega'
    const yAxis = state.surfaceYAxis || 'time'; // 'time'|'iv'
    const isDollarMetric = metric === 'pnl' || metric === 'value' || metric === 'theta' || metric === 'vega';
    const scaleMult = isDollarMetric ? mult : 1;

    ctx.clearRect(0, 0, w, h);

    // Subtle radial stage backdrop
    const bgGrad = ctx.createRadialGradient(w * 0.5, h * 0.48, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.65);
    if (isDark) {
      bgGrad.addColorStop(0, '#131d33');
      bgGrad.addColorStop(1, '#080c14');
    } else {
      bgGrad.addColorStop(0, '#f8fafc');
      bgGrad.addColorStop(1, '#e2e8f0');
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const { minS, maxS } = C.computeSpotRange(state);
    const hasEvent = yAxis === 'time' && state.event && state.event.enabled;
    const maxDte = Math.max(45, state.dte, state.entry.dte, hasEvent ? state.event.dte + 8 : 0);
    const minIv = 10;
    const maxIv = Math.max(100, Math.ceil((state.iv + 25) / 10) * 10);

    const nx = 32;
    const ny = 24;

    // Build X (Stock Price) array
    const xVals = [];
    for (let i = 0; i <= nx; i++) {
      xVals.push(minS + ((maxS - minS) * i) / nx);
    }

    // Build Y (DTE or IV) array — include razor-sharp event pre/post slices for 3D waterfall cliff!
    let yVals = [];
    for (let j = 0; j <= ny; j++) {
      if (yAxis === 'time') {
        // yNorm = -1 -> maxDte (far), yNorm = +1 -> 0 DTE (front/expiry!)
        const dte = maxDte * (1 - j / ny);
        yVals.push(Math.max(0.25, dte)); // keep 0.25d min so Gamma/Theta don't explode to Infinity
      } else {
        yVals.push(minIv + ((maxIv - minIv) * j) / ny);
      }
    }
    if (hasEvent && state.event.dte > 0.5 && state.event.dte < maxDte - 0.5) {
      yVals.push(state.event.dte + 0.08);
      yVals.push(state.event.dte - 0.08);
      yVals.sort((a, b) => b - a);
    }
    const nyCount = yVals.length - 1;

    // Evaluate surface grid Z[i][j]
    const Z = [];
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (let i = 0; i <= nx; i++) {
      const col = new Float64Array(nyCount + 1);
      const s = xVals[i];
      for (let j = 0; j <= nyCount; j++) {
        const yv = yVals[j];
        const dte = yAxis === 'time' ? yv : Math.max(0.25, state.dte);
        const sigma =
          yAxis === 'time'
            ? M.effectiveSigma(state.iv, dte, state.event)
            : M.effectiveSigma(yv, dte, state.event);
        const ev = M.evaluatePosition(state.legs, {
          S: s,
          T: dte / 365,
          sigma,
          r: state.r / 100,
          q: state.q / 100,
        });
        let val = ev[metric] * scaleMult;
        // Soft-clamp extreme 0.25d Gamma/Theta spikes so the entire surface stays readable
        if (metric === 'gamma') val = clamp(val, -0.5, 0.5);
        col[j] = val;
        if (val < minZ) minZ = val;
        if (val > maxZ) maxZ = val;
      }
      Z.push(col);
    }

    if (metric === 'pnl') {
      minZ = Math.min(minZ, -0.5 * mult);
      maxZ = Math.max(maxZ, 0.5 * mult);
    } else if (Math.abs(maxZ - minZ) < 1e-6) {
      minZ -= 0.5;
      maxZ += 0.5;
    }

    const zSpan = Math.max(1e-6, maxZ - minZ);
    const zMinWorld = -0.46;
    const zMaxWorld = 0.62;

    const toNormX = (s) => -1 + (2 * (s - minS)) / (maxS - minS);
    const toNormY = (yv) =>
      yAxis === 'time'
        ? -1 + (2 * (maxDte - yv)) / maxDte
        : -1 + (2 * (yv - minIv)) / (maxIv - minIv);
    const toNormZ = (zv) => zMinWorld + ((zv - minZ) / zSpan) * (zMaxWorld - zMinWorld);

    const project = makeProjector(w, h);

    // 1. Draw 3D floor grid box & axes
    const gridColor = isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(15, 23, 42, 0.14)';
    const axisColor = isDark ? 'rgba(148, 163, 184, 0.38)' : 'rgba(15, 23, 42, 0.35)';
    const textColor = isDark ? '#94a3b8' : '#475569';
    const textStrong = isDark ? '#e2e8f0' : '#0f172a';

    ctx.lineWidth = 1;
    ctx.strokeStyle = gridColor;
    for (let k = 0; k <= 4; k++) {
      const t = -1 + (2 * k) / 4;
      const p1 = project(t, -1, zMinWorld);
      const p2 = project(t, 1, zMinWorld);
      ctx.beginPath();
      ctx.moveTo(p1.sx, p1.sy);
      ctx.lineTo(p2.sx, p2.sy);
      ctx.stroke();

      const p3 = project(-1, t, zMinWorld);
      const p4 = project(1, t, zMinWorld);
      ctx.beginPath();
      ctx.moveTo(p3.sx, p3.sy);
      ctx.lineTo(p4.sx, p4.sy);
      ctx.stroke();
    }

    // Back-wall vertical Z reference lines
    ctx.strokeStyle = axisColor;
    const corners = [
      project(-1, -1, zMinWorld),
      project(1, -1, zMinWorld),
      project(1, 1, zMinWorld),
      project(-1, 1, zMinWorld),
    ];
    ctx.beginPath();
    ctx.moveTo(corners[0].sx, corners[0].sy);
    for (let c = 1; c < 4; c++) ctx.lineTo(corners[c].sx, corners[c].sy);
    ctx.closePath();
    ctx.stroke();

    // Vertical Z pillar at (-1, -1)
    const zBot = project(-1, -1, zMinWorld);
    const zTop = project(-1, -1, zMaxWorld);
    ctx.beginPath();
    ctx.moveTo(zBot.sx, zBot.sy);
    ctx.lineTo(zTop.sx, zTop.sy);
    ctx.stroke();

    // 2. Build all quads with surface normals & depth for painter's sort
    const light = { x: -0.45, y: -0.4, z: 0.8 };
    const quads = [];

    for (let i = 0; i < nx; i++) {
      const x0 = toNormX(xVals[i]);
      const x1 = toNormX(xVals[i + 1]);
      for (let j = 0; j < nyCount; j++) {
        const y0 = toNormY(yVals[j]);
        const y1 = toNormY(yVals[j + 1]);

        const z00 = Z[i][j];
        const z10 = Z[i + 1][j];
        const z11 = Z[i + 1][j + 1];
        const z01 = Z[i][j + 1];

        const w00 = toNormZ(z00);
        const w10 = toNormZ(z10);
        const w11 = toNormZ(z11);
        const w01 = toNormZ(z01);

        const p00 = project(x0, y0, w00);
        const p10 = project(x1, y0, w10);
        const p11 = project(x1, y1, w11);
        const p01 = project(x0, y1, w01);

        // Compute quad normal for lighting
        const ux = x1 - x0, uy = 0, uz = w10 - w00;
        const vx = 0, vy = y1 - y0, vz = w01 - w00;
        let nxv = uy * vz - uz * vy;
        let nyv = uz * vx - ux * vz;
        let nzv = ux * vy - uy * vx;
        const nLen = Math.hypot(nxv, nyv, nzv) || 1;
        nxv /= nLen;
        nyv /= nLen;
        nzv /= nLen;
        if (nzv < 0) {
          nxv = -nxv;
          nyv = -nyv;
          nzv = -nzv;
        }
        const dot = Math.abs(nxv * light.x + nyv * light.y + nzv * light.z);

        const avgZVal = 0.25 * (z00 + z10 + z11 + z01);
        const avgDepth = 0.25 * (p00.depth + p10.depth + p11.depth + p01.depth);

        const isEventWall =
          hasEvent && yVals[j] >= state.event.dte && yVals[j + 1] < state.event.dte;

        quads.push({
          pts: [p00, p10, p11, p01],
          depth: avgDepth,
          avgZVal,
          dot,
          sMid: 0.5 * (xVals[i] + xVals[i + 1]),
          yMid: 0.5 * (yVals[j] + yVals[j + 1]),
          isEventWall,
        });
      }
    }

    // Optional translucent $0 Breakeven plane in P&L mode (rendered right at z = 0)
    const zeroWorld = metric === 'pnl' ? toNormZ(0) : null;
    if (zeroWorld != null && zeroWorld > zMinWorld && zeroWorld < zMaxWorld) {
      const zp = [
        project(-1, -1, zeroWorld),
        project(1, -1, zeroWorld),
        project(1, 1, zeroWorld),
        project(-1, 1, zeroWorld),
      ];
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(zp[0].sx, zp[0].sy);
      for (let c = 1; c < 4; c++) ctx.lineTo(zp[c].sx, zp[c].sy);
      ctx.closePath();
      ctx.fillStyle = isDark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(2, 132, 199, 0.06)';
      ctx.fill();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = isDark ? 'rgba(56, 189, 248, 0.35)' : 'rgba(2, 132, 199, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    // Painter's sort: farthest (largest depth) first -> nearest last
    quads.sort((a, b) => b.depth - a.depth);
    lastProjectedQuads = quads;

    const wireStroke = isDark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.12)';
    const eventWallStroke = 'rgba(251, 191, 36, 0.65)';

    for (let q = 0; q < quads.length; q++) {
      const quad = quads[q];
      const pts = quad.pts;
      ctx.beginPath();
      ctx.moveTo(pts[0].sx, pts[0].sy);
      ctx.lineTo(pts[1].sx, pts[1].sy);
      ctx.lineTo(pts[2].sx, pts[2].sy);
      ctx.lineTo(pts[3].sx, pts[3].sy);
      ctx.closePath();

      if (quad.isEventWall) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.62)';
        ctx.fill();
        ctx.strokeStyle = eventWallStroke;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      } else {
        const rgb = colorForMetric(metric, quad.avgZVal, minZ, maxZ, isDark);
        ctx.fillStyle = shadeColor(rgb, quad.dot, isDark);
        ctx.fill();
        ctx.strokeStyle = wireStroke;
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }
    }

    // Highlight hovered quad if present
    if (hoveredQuad) {
      const pts = hoveredQuad.pts;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(pts[0].sx, pts[0].sy);
      ctx.lineTo(pts[1].sx, pts[1].sy);
      ctx.lineTo(pts[2].sx, pts[2].sy);
      ctx.lineTo(pts[3].sx, pts[3].sy);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255, 255, 255, 0.32)';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();
    }

    // 3. Draw glowing 3D Beacon Pin at exact current (S, DTE/IV, current Z)
    const curS = clamp(state.S, minS, maxS);
    const curY = yAxis === 'time' ? clamp(state.dte, 0.25, maxDte) : clamp(state.iv, minIv, maxIv);
    const curSigma = M.effectiveSigma(state.iv, Math.max(0.25, state.dte), state.event);
    const evCur = M.evaluatePosition(state.legs, {
      S: curS,
      T: Math.max(0.25, state.dte) / 365,
      sigma: curSigma,
      r: state.r / 100,
      q: state.q / 100,
    });
    let curZVal = evCur[metric] * scaleMult;
    if (metric === 'gamma') curZVal = clamp(curZVal, -0.5, 0.5);

    const pinBase = project(toNormX(curS), toNormY(curY), zMinWorld);
    const pinTop = project(toNormX(curS), toNormY(curY), toNormZ(curZVal));

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(pinBase.sx, pinBase.sy);
    ctx.lineTo(pinTop.sx, pinTop.sy);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.setLineDash([]);

    // Floor ring
    ctx.beginPath();
    ctx.arc(pinBase.sx, pinBase.sy, 4, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.5)';
    ctx.fill();

    // Glowing pin orb on the surface
    ctx.beginPath();
    ctx.arc(pinTop.sx, pinTop.sy, 11, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pinTop.sx, pinTop.sy, 5.2, 0, Math.PI * 2);
    ctx.fillStyle = '#38bdf8';
    ctx.fill();
    ctx.strokeStyle = isDark ? '#080c14' : '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    // 4. Axis Tick Labels — dynamically pick front-most X & Y floor edges so labels never hide behind surface
    ctx.font = '600 10.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillStyle = textColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const yFrontEdge = project(0, -1, zMinWorld).depth < project(0, 1, zMinWorld).depth ? -1 : 1;
    const xFrontEdge = project(-1, 0, zMinWorld).depth < project(1, 0, zMinWorld).depth ? -1 : 1;

    // X ticks (Stock Price)
    for (let k = 0; k <= 4; k++) {
      const sVal = minS + ((maxS - minS) * k) / 4;
      const p = project(toNormX(sVal), yFrontEdge * 1.14, zMinWorld);
      ctx.fillText('$' + Math.round(sVal), p.sx, p.sy);
    }
    const xTitleP = project(0, yFrontEdge * 1.32, zMinWorld);
    ctx.fillStyle = textStrong;
    ctx.fillText('Stock Price ($)', xTitleP.sx, xTitleP.sy);

    // Y ticks (DTE or IV)
    ctx.fillStyle = textColor;
    for (let k = 0; k <= 3; k++) {
      const frac = k / 3;
      const yv = yAxis === 'time' ? maxDte * (1 - frac) : minIv + (maxIv - minIv) * frac;
      const p = project(xFrontEdge * 1.16, -1 + 2 * frac, zMinWorld);
      ctx.fillText(yAxis === 'time' ? Math.round(yv) + 'd' : Math.round(yv) + '%', p.sx, p.sy);
    }
    const yTitleP = project(xFrontEdge * 1.36, 0, zMinWorld);
    ctx.fillStyle = textStrong;
    ctx.fillText(yAxis === 'time' ? 'Days to Expiry' : 'Implied Vol %', yTitleP.sx, yTitleP.sy);

    // Z min / max labels
    ctx.fillStyle = textColor;
    ctx.textAlign = 'right';
    const zTopLbl = project(-1.08, -1.04, zMaxWorld);
    const zBotLbl = project(-1.08, -1.04, zMinWorld);
    ctx.fillText(formatZVal(metric, maxZ, mult), zTopLbl.sx, zTopLbl.sy);
    ctx.fillText(formatZVal(metric, minZ, mult), zBotLbl.sx, zBotLbl.sy);

    // 5. Floating HUD readout (top-left: Current pin OR hovered 3D cell)
    const hudText = hoveredQuad
      ? `Hover: S $${hoveredQuad.sMid.toFixed(1)} · ${
          yAxis === 'time' ? Math.round(hoveredQuad.yMid) + 'd' : hoveredQuad.yMid.toFixed(0) + '% IV'
        } → ${formatZVal(metric, hoveredQuad.avgZVal, mult)}`
      : `Live Pin: S $${curS.toFixed(2)} · ${
          yAxis === 'time' ? Math.round(state.dte) + ' DTE' : state.iv.toFixed(0) + '% IV'
        } → ${formatZVal(metric, curZVal, mult)}`;

    ctx.save();
    ctx.font = '600 11.5px "JetBrains Mono", ui-monospace, monospace';
    const tw = ctx.measureText(hudText).width;
    ctx.beginPath();
    ctx.roundRect(14, 12, tw + 20, 26, 7);
    ctx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)';
    ctx.fill();
    ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.25)' : 'rgba(15, 23, 42, 0.15)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = hoveredQuad ? '#fbbf24' : '#38bdf8';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(hudText, 24, 25.5);

    if (hasEvent) {
      const evBadge = `⚡ 3D Event Cliff @ ${state.event.dte}d (±${state.event.movePct}%)`;
      const ew = ctx.measureText(evBadge).width;
      ctx.beginPath();
      ctx.roundRect(w - ew - 34, 12, ew + 20, 26, 7);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.stroke();
      ctx.fillStyle = '#fbbf24';
      ctx.fillText(evBadge, w - ew - 24, 25.5);
    }
    ctx.restore();
  }

  function pointInQuad(px, py, pts) {
    // Winding / sign test for convex projected quad
    let pos = 0;
    let neg = 0;
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      const cross = (b.sx - a.sx) * (py - a.sy) - (b.sy - a.sy) * (px - a.sx);
      if (cross > 0) pos++;
      else if (cross < 0) neg++;
    }
    return pos === 0 || neg === 0;
  }

  function pickQuadAt(x, y) {
    // Search front-to-back (end of painter-sorted array first)
    for (let i = lastProjectedQuads.length - 1; i >= 0; i--) {
      if (pointInQuad(x, y, lastProjectedQuads[i].pts)) {
        return lastProjectedQuads[i];
      }
    }
    return null;
  }

  function bind3DInteraction(canvas, getState, onRedraw) {
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let spinRaf = null;

    const tickSpin = () => {
      if (!camera.autoSpin) {
        spinRaf = null;
        return;
      }
      camera.yaw += 0.008;
      onRedraw();
      spinRaf = requestAnimationFrame(tickSpin);
    };

    canvas.addEventListener('pointerdown', (e) => {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      camera.autoSpin = false;
      const spinBtn = document.getElementById('btn3dSpin');
      if (spinBtn) spinBtn.classList.remove('active');
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      if (dragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        lastX = e.clientX;
        lastY = e.clientY;
        camera.yaw += dx * 0.009;
        camera.pitch = clamp(camera.pitch + dy * 0.008, 0.08, 1.48);
        hoveredQuad = null;
        onRedraw();
      } else {
        const hit = pickQuadAt(e.clientX - rect.left, e.clientY - rect.top);
        if (hit !== hoveredQuad) {
          hoveredQuad = hit;
          onRedraw();
        }
      }
    });

    canvas.addEventListener('pointerup', () => {
      dragging = false;
    });

    canvas.addEventListener('pointerleave', () => {
      dragging = false;
      if (hoveredQuad) {
        hoveredQuad = null;
        onRedraw();
      }
    });

    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        camera.zoom = clamp(camera.zoom * (e.deltaY > 0 ? 0.93 : 1.07), 0.65, 1.8);
        onRedraw();
      },
      { passive: false }
    );

    return {
      setPreset(name) {
        camera.autoSpin = false;
        const spinBtn = document.getElementById('btn3dSpin');
        if (spinBtn) spinBtn.classList.remove('active');
        if (name === 'iso') {
          camera.yaw = 0.58;
          camera.pitch = 0.52;
          camera.zoom = 1.0;
        } else if (name === 'payoff') {
          camera.yaw = 0.0;
          camera.pitch = 0.22;
          camera.zoom = 1.05;
        } else if (name === 'decay') {
          camera.yaw = -1.52;
          camera.pitch = 0.28;
          camera.zoom = 1.05;
        } else if (name === 'top') {
          camera.yaw = -0.02;
          camera.pitch = 1.44;
          camera.zoom = 1.05;
        }
        onRedraw();
      },
      toggleSpin() {
        camera.autoSpin = !camera.autoSpin;
        if (camera.autoSpin && !spinRaf) {
          spinRaf = requestAnimationFrame(tickSpin);
        }
        return camera.autoSpin;
      },
    };
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Surface3D = {
    render: render3DSurface,
    bind: bind3DInteraction,
  };
})(window);
