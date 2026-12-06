/**
 * Black-Scholes-Merton Pricing & Greeks Engine
 * Supports European Calls, Puts, and Underlying Stock legs with continuous dividend yield.
 */
(function (global) {
  'use strict';

  const SQRT_2PI = Math.sqrt(2 * Math.PI);
  const INV_SQRT_2PI = 1 / SQRT_2PI;

  /**
   * Standard normal probability density function n(x)
   */
  function normPDF(x) {
    return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
  }

  /**
   * Standard normal cumulative distribution function N(x)
   * Abramowitz & Stegun 26.2.17 approximation (max error < 7.5e-8)
   */
  function normCDF(x) {
    if (x < -10) return 0;
    if (x > 10) return 1;
    const sign = x < 0 ? -1 : 1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.2316419 * ax);
    const d = normPDF(ax);
    const poly =
      t *
      (0.31938153 +
        t *
          (-0.356563782 +
            t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    const cdf = 1 - d * poly;
    return sign === 1 ? cdf : 1 - cdf;
  }

  /**
   * Price a single option leg using Black-Scholes-Merton.
   *
   * @param {Object} p
   * @param {'call'|'put'|'stock'} p.type
   * @param {number} p.S - Underlying spot price
   * @param {number} p.K - Strike price (ignored for stock)
   * @param {number} p.T - Time to expiration in years (DTE / 365)
   * @param {number} p.sigma - Annualized implied volatility (decimal, e.g., 0.30)
   * @param {number} p.r - Annualized risk-free rate (decimal, e.g., 0.045)
   * @param {number} [p.q=0] - Annualized continuous dividend yield (decimal)
   * @returns {Object} price, intrinsic, extrinsic, delta, gamma, theta (per day), vega (per 1% IV), rho (per 1% rate), vanna, charm, itmProb
   */
  function priceLeg({ type, S, K, T, sigma, r, q = 0 }) {
    const spot = Math.max(S, 0.0001);

    if (type === 'stock') {
      return {
        price: spot,
        intrinsic: spot,
        extrinsic: 0,
        delta: 1,
        gamma: 0,
        theta: 0,
        vega: 0,
        rho: 0,
        vanna: 0,
        charm: 0,
        itmProb: 1,
      };
    }

    const isCall = type === 'call';
    const strike = Math.max(K, 0.0001);
    const intrinsic = isCall
      ? Math.max(spot - strike, 0)
      : Math.max(strike - spot, 0);

    // Handle expiration (T <= 0) or near-zero volatility
    if (T <= 1e-6 || sigma <= 1e-6) {
      let delta = 0;
      if (isCall) {
        delta = spot > strike ? 1 : spot < strike ? 0 : 0.5;
      } else {
        delta = spot < strike ? -1 : spot > strike ? 0 : -0.5;
      }
      const itmProb = isCall
        ? spot > strike
          ? 1
          : spot < strike
            ? 0
            : 0.5
        : spot < strike
          ? 1
          : spot > strike
            ? 0
            : 0.5;
      return {
        price: intrinsic,
        intrinsic,
        extrinsic: 0,
        delta,
        gamma: 0,
        theta: 0,
        vega: 0,
        rho: 0,
        vanna: 0,
        charm: 0,
        itmProb,
      };
    }

    const sqrtT = Math.sqrt(T);
    const volSqrtT = sigma * sqrtT;
    const d1 =
      (Math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * T) / volSqrtT;
    const d2 = d1 - volSqrtT;

    const expQT = Math.exp(-q * T);
    const expRT = Math.exp(-r * T);
    const nd1 = normPDF(d1);
    const Nd1 = normCDF(d1);
    const Nd2 = normCDF(d2);
    const NnegD1 = normCDF(-d1);
    const NnegD2 = normCDF(-d2);

    let price, delta, thetaAnnual, rhoAnnual, itmProb;

    if (isCall) {
      price = spot * expQT * Nd1 - strike * expRT * Nd2;
      delta = expQT * Nd1;
      thetaAnnual =
        (-spot * expQT * nd1 * sigma) / (2 * sqrtT) -
        r * strike * expRT * Nd2 +
        q * spot * expQT * Nd1;
      rhoAnnual = strike * T * expRT * Nd2;
      itmProb = Nd2;
    } else {
      price = strike * expRT * NnegD2 - spot * expQT * NnegD1;
      delta = expQT * (Nd1 - 1);
      thetaAnnual =
        (-spot * expQT * nd1 * sigma) / (2 * sqrtT) +
        r * strike * expRT * NnegD2 -
        q * spot * expQT * NnegD1;
      rhoAnnual = -strike * T * expRT * NnegD2;
      itmProb = NnegD2;
    }

    price = Math.max(price, intrinsic);
    const extrinsic = Math.max(price - intrinsic, 0);

    const gamma = (expQT * nd1) / (spot * volSqrtT);
    // Vega per 1% (+0.01) change in IV
    const vega = (spot * expQT * nd1 * sqrtT) / 100;
    // Theta per calendar day
    const theta = thetaAnnual / 365;
    // Rho per 1% (+0.01) change in interest rate
    const rho = rhoAnnual / 100;

    // 2nd order Greeks for deeper intuition
    // Vanna: d(Delta)/d(IV per 1%)
    const vanna = ((-expQT * nd1 * d2) / sigma) / 100;
    // Charm: d(Delta)/d(day passing) (positive means delta rises as 1 day passes)
    const charmAnnual =
      q * expQT * (isCall ? Nd1 : Nd1 - 1) -
      expQT *
        nd1 *
        ((2 * (r - q) * T - d2 * volSqrtT) / (2 * T * volSqrtT));
    const charm = -charmAnnual / 365; // sign adjusted for +1 day closer to expiration

    return {
      price,
      intrinsic,
      extrinsic,
      delta,
      gamma,
      theta,
      vega,
      rho,
      vanna,
      charm,
      itmProb,
    };
  }

  /**
   * Evaluate a multi-leg portfolio at given market conditions.
   * Each leg: { id, type: 'call'|'put'|'stock', side: 1|-1, qty: number, strike: number, entryPrice: number }
   * Returns per-share aggregate metrics (multiply dollar figures by contractMultiplier for per-contract view).
   */
  function evaluatePosition(legs, params) {
    const { S, T, sigma, r, q = 0 } = params;
    let value = 0;
    let entryCost = 0;
    let intrinsic = 0;
    let extrinsic = 0;
    let delta = 0;
    let gamma = 0;
    let theta = 0;
    let vega = 0;
    let rho = 0;
    let vanna = 0;
    let charm = 0;

    const baseDte = T * 365;
    const legResults = legs.map((leg) => {
      const legSigma = Math.max(0.005, sigma + (leg.ivOffset || 0));
      const legT =
        leg.dteOffset && leg.dteOffset !== 0
          ? Math.max(0, baseDte + leg.dteOffset) / 365
          : T;
      const m = priceLeg({
        type: leg.type,
        S,
        K: leg.strike,
        T: legT,
        sigma: legSigma,
        r,
        q,
      });
      const weight = leg.side * leg.qty;
      const legEntry = leg.entryPrice != null ? leg.entryPrice : m.price;
      const legPnl = (m.price - legEntry) * weight;

      value += m.price * weight;
      entryCost += legEntry * weight;
      intrinsic += m.intrinsic * weight;
      extrinsic += m.extrinsic * weight;
      delta += m.delta * weight;
      gamma += m.gamma * weight;
      theta += m.theta * weight;
      vega += m.vega * weight;
      rho += m.rho * weight;
      vanna += m.vanna * weight;
      charm += m.charm * weight;

      return {
        ...leg,
        metrics: m,
        entryPrice: legEntry,
        pnl: legPnl,
      };
    });

    const pnl = value - entryCost;

    return {
      value,
      entryCost,
      pnl,
      intrinsic,
      extrinsic,
      delta,
      gamma,
      theta,
      vega,
      rho,
      vanna,
      charm,
      legs: legResults,
    };
  }

  /**
   * Compute breakeven prices at expiration across [minS, maxS] by scanning and bisecting zero-crossings.
   */
  function findBreakevens(legs, params, minS, maxS, steps = 400) {
    const breakevens = [];
    const evalExpiry = (s) =>
      evaluatePosition(legs, { ...params, S: s, T: 0 }).pnl;

    let prevS = minS;
    let prevY = evalExpiry(prevS);

    for (let i = 1; i <= steps; i++) {
      const currS = minS + ((maxS - minS) * i) / steps;
      const currY = evalExpiry(currS);

      if (Math.abs(currY) < 1e-6) {
        if (
          breakevens.length === 0 ||
          Math.abs(currS - breakevens[breakevens.length - 1]) > 0.2
        ) {
          breakevens.push(currS);
        }
      } else if ((prevY < 0 && currY > 0) || (prevY > 0 && currY < 0)) {
        // Bisection refinement
        let lo = prevS;
        let hi = currS;
        let loY = prevY;
        for (let iter = 0; iter < 24; iter++) {
          const mid = 0.5 * (lo + hi);
          const midY = evalExpiry(mid);
          if ((loY < 0 && midY < 0) || (loY > 0 && midY > 0)) {
            lo = mid;
            loY = midY;
          } else {
            hi = mid;
          }
        }
        const root = 0.5 * (lo + hi);
        if (
          breakevens.length === 0 ||
          Math.abs(root - breakevens[breakevens.length - 1]) > 0.2
        ) {
          breakevens.push(root);
        }
      }

      prevS = currS;
      prevY = currY;
    }

    return breakevens;
  }

  /**
   * Estimate Probability of Profit (PoP) at expiration using log-normal distribution
   * centered on current S, T, sigma, r, q.
   */
  function computeProbabilityOfProfit(legs, params, minS, maxS, steps = 320) {
    const { S, T, sigma, r, q = 0 } = params;
    if (T <= 1e-6 || sigma <= 1e-6) {
      const pnlNow = evaluatePosition(legs, { ...params, T: 0 }).pnl;
      return pnlNow > 0 ? 1 : 0;
    }

    const drift = (r - q - 0.5 * sigma * sigma) * T;
    const volSqrtT = sigma * Math.sqrt(T);

    // Integrate log-normal probability over profitable expiry regions (wider range for accuracy)
    const low = Math.max(0.01, S * Math.exp(drift - 4.5 * volSqrtT));
    const high = S * Math.exp(drift + 4.5 * volSqrtT);
    const ds = (high - low) / steps;

    let probProfit = 0;
    let totalProb = 0;

    for (let i = 0; i < steps; i++) {
      const sMid = low + (i + 0.5) * ds;
      const z = (Math.log(sMid / S) - drift) / volSqrtT;
      // Log-normal PDF: n(z) / (sMid * volSqrtT)
      const weight = (normPDF(z) / (sMid * volSqrtT)) * ds;
      totalProb += weight;
      const pnl = evaluatePosition(legs, { ...params, S: sMid, T: 0 }).pnl;
      if (pnl > 0) {
        probProfit += weight;
      }
    }

    return totalProb > 0 ? Math.min(1, Math.max(0, probProfit / totalProb)) : 0;
  }

  /**
   * Compute Max Profit and Max Loss at expiration, detecting unbounded tails.
   */
  function computeExpiryExtremes(legs, params) {
    const strikes = legs
      .filter((l) => l.type !== 'stock')
      .map((l) => l.strike);
    const ref = Math.max(params.S, ...(strikes.length ? strikes : [100]));
    const testPoints = new Set([0.01, ref * 0.25, ref * 0.5, ref * 2, ref * 5, ref * 10]);
    strikes.forEach((k) => {
      testPoints.add(Math.max(0.01, k - 0.01));
      testPoints.add(k);
      testPoints.add(k + 0.01);
    });

    const sorted = Array.from(testPoints).sort((a, b) => a - b);
    let maxPnl = -Infinity;
    let minPnl = Infinity;

    for (const s of sorted) {
      const y = evaluatePosition(legs, { ...params, S: s, T: 0 }).pnl;
      if (y > maxPnl) maxPnl = y;
      if (y < minPnl) minPnl = y;
    }

    // Check right-tail slope for unlimited upside/downside
    const yFar1 = evaluatePosition(legs, { ...params, S: ref * 20, T: 0 }).pnl;
    const yFar2 = evaluatePosition(legs, { ...params, S: ref * 30, T: 0 }).pnl;
    const rightSlope = (yFar2 - yFar1) / (ref * 10);

    const unlimitedProfit = rightSlope > 1e-4;
    const unlimitedLoss = rightSlope < -1e-4;

    return {
      maxProfit: unlimitedProfit ? Infinity : maxPnl,
      maxLoss: unlimitedLoss ? -Infinity : minPnl,
      unlimitedProfit,
      unlimitedLoss,
    };
  }

  /**
   * Log-normal PDF at stock price s given current S, T, sigma, r, q.
   */
  function logNormalPDF(s, { S, T, sigma, r, q = 0 }) {
    if (s <= 0 || T <= 1e-6 || sigma <= 1e-6) return 0;
    const volSqrtT = sigma * Math.sqrt(T);
    const drift = (r - q - 0.5 * sigma * sigma) * T;
    const z = (Math.log(s / S) - drift) / volSqrtT;
    return normPDF(z) / (s * volSqrtT);
  }

  /**
   * Compute effective annualized volatility (decimal) given base IV, remaining DTE,
   * and an optional scheduled event (e.g., Earnings/FOMC/FDA) at eventDte with expected 1-sigma move %.
   *
   * Total variance decomposition:
   *   sigma_eff^2 * T = sigma_base^2 * T + m_event^2   (while dte >= eventDte, event still ahead)
   *   sigma_eff^2 * T = sigma_base^2 * T               (when dte < eventDte, event has passed -> IV crush!)
   */
  function effectiveSigma(baseIvPct, dte, eventCfg) {
    const baseSigma = Math.max(0.005, baseIvPct / 100);
    if (!eventCfg || !eventCfg.enabled || dte <= 0) {
      return baseSigma;
    }
    if (dte < eventCfg.dte) {
      return baseSigma;
    }
    const T = Math.max(dte, 0.25) / 365;
    const m = Math.max(0, eventCfg.movePct) / 100;
    return Math.sqrt(baseSigma * baseSigma + (m * m) / T);
  }

  /**
   * Estimate true 1-day effective theta (per share) under event variance:
   * compares position value at (dte - 1) vs (dte).
   */
  function effectiveDailyTheta(legs, { S, dte, baseIvPct, r, q = 0, eventCfg }) {
    if (dte <= 0) return 0;
    const sNow = effectiveSigma(baseIvPct, dte, eventCfg);
    const nextDte = Math.max(0, dte - 1);
    const sNext = effectiveSigma(baseIvPct, nextDte, eventCfg);
    const vNow = evaluatePosition(legs, { S, T: dte / 365, sigma: sNow, r, q }).value;
    const vNext = evaluatePosition(legs, { S, T: nextDte / 365, sigma: sNext, r, q }).value;
    return vNext - vNow;
  }

  global.OptViz = global.OptViz || {};
  global.OptViz.Math = {
    normPDF,
    normCDF,
    priceLeg,
    evaluatePosition,
    findBreakevens,
    computeProbabilityOfProfit,
    computeExpiryExtremes,
    logNormalPDF,
    effectiveSigma,
    effectiveDailyTheta,
  };
})(window);
